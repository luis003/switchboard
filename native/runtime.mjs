/** Run one bounded reconciliation pass using only the Airtable Automation SDK. */
export async function runNative(base, output, contract, planner, resolveConfiguration) {
    const api = await resolveConfiguration(base, contract, planner.validateConfig);
    const { fail, isId, rows, cells, linkedId, config, types, requests, tasks, state, routes,
        inputs, childStatuses, parentStatuses } = api;
    const stateKeys = ['key', 'token', 'pending', 'cursor'];
    const [control] = await rows(state, stateKeys, 1);
    if (control?.key !== 'runtime') fail('NATIVE_STATE_MISSING');
    if (control.token || control.pending) fail('NATIVE_RECONCILIATION_REQUIRED');
    const destinations = [...routes].map(([team, { table }]) => [team, table.id]);
    let cursor = null;
    if (control.cursor !== null) {
        let saved;
        try { saved = JSON.parse(control.cursor); } catch { fail('NATIVE_STATE_INVALID'); }
        if (saved?.baseId !== base.id || !isId(saved.after, 'rec') || !Array.isArray(saved.destinations) ||
            saved.destinations.some((entry) => !Array.isArray(entry) || entry.length !== 2)) fail('NATIVE_STATE_INVALID');
        const current = new Map(destinations);
        if (new Map(saved.destinations).size !== saved.destinations.length ||
            saved.destinations.some(([team, table]) => current.get(team) !== table)) fail('NATIVE_DESTINATION_CHANGED');
        cursor = saved.after;
    }

    const requestRows = await rows(requests, ['title', 'type', 'status', ...[...inputs.values()].map(({ projectionKey }) =>
        projectionKey)], 300);
    const knownRequests = new Map(requestRows.map((row) => [row.id, row]));
    const templatesByType = new Map([...types].map(([key, { lanes }]) => [
        key, new Map(lanes.flatMap((lane) => lane.taskTemplates.map((template) => [
            JSON.stringify([lane.key, template]), lane.teamKey,
        ]))),
    ]));
    function keyFor(requestId, lane, template) {
        return JSON.stringify([base.id, 'native', requestId, lane, template]);
    }
    const centralKeys = ['title', 'key', 'lane', 'template', 'team', 'status', 'request'];
    const allCentral = new Map();
    const byRequest = new Map();
    function readCentral(row) {
        const requestId = linkedId(row.request);
        const known = knownRequests.get(requestId);
        const team = templatesByType.get(known?.type)?.get(JSON.stringify([row.lane, row.template]));
        if (!team || row.team !== team || row.key !== keyFor(requestId, row.lane, row.template) ||
            typeof row.title !== 'string' || !row.title.trim() || !childStatuses.has(row.status)) {
            fail('NATIVE_INVALID_CENTRAL_TASK');
        }
        return { ...row, requestId };
    }
    const allTaskIds = new Set();
    for (const row of await rows(tasks, centralKeys, 1500)) {
        const task = readCentral(row);
        if (allCentral.has(task.key)) fail('NATIVE_DUPLICATE_TASK_KEY');
        allCentral.set(task.key, task);
        allTaskIds.add(task.id);
        if (!byRequest.has(task.requestId)) byRequest.set(task.requestId, []);
        byRequest.get(task.requestId).push(task);
    }
    const centralById = new Map([...allCentral.values()].map((task) => [task.id, task]));
    const workByTask = new Map();
    let totalWork = 0;
    for (const [team, work] of routes) {
        const workRows = await rows(work, ['task', 'status'], 1500);
        totalWork += workRows.length;
        if (totalWork > 1500) fail('NATIVE_RECORD_LIMIT');
        for (const row of workRows) {
            const taskId = linkedId(row.task);
            const task = centralById.get(taskId);
            if (task?.team !== team || !childStatuses.has(row.status)) fail('NATIVE_INVALID_TEAM_WORK');
            if (workByTask.has(taskId)) fail('NATIVE_DUPLICATE_TEAM_WORK');
            workByTask.set(taskId, row);
        }
    }
    for (const task of allCentral.values()) {
        if (task.status !== 'queued' && !workByTask.has(task.id)) fail('NATIVE_MISSING_TEAM_WORK');
    }

    const report = { checked: 0, skipped: 0, tasksCreated: 0, delivered: 0, taskUpdates: 0, requestUpdates: 0 };
    const centralCreates = [];
    const workCreates = new Map();
    const taskUpdates = [];
    const requestUpdates = [];
    const candidates = requestRows.sort((left, right) => left.id < right.id ? -1 : 1);
    const start = cursor === null ? 0 : candidates.findIndex(({ id }) => id > cursor);
    const order = start <= 0 ? candidates : [...candidates.slice(start), ...candidates.slice(0, start)];
    let checkedTasks = 0;
    let after = cursor;

    function plannedRequest(row, existing) {
        if (typeof row.title !== 'string' || !row.title.trim() || row.title.length > 240 ||
            !types.has(row.type) || (row.status !== null && !parentStatuses.has(row.status))) return null;
        const fields = {};
        for (const [key, { projectionKey, type }] of inputs) {
            const value = row[projectionKey];
            if (value === null && type !== 'boolean') continue;
            const projected = value === null ? false : value;
            if (typeof projected !== type) return null;
            Object.defineProperty(fields, key, { value: projected, enumerable: true });
        }
        try {
            return planner.planIntake(config, {
                tenantId: base.id, installationId: 'native', requestId: row.id, typeKey: row.type, fields,
            }, existing.map(({ key }) => key));
        } catch { return null; }
    }
    function requestStatus(statuses, lanes) {
        if (statuses.includes('blocked') || lanes.some(({ status }) => status === 'blocked')) return 'blocked';
        if (!statuses.length) return null;
        if (statuses.every((status) => status === 'done')) return 'complete';
        if (statuses.every((status) => status === 'queued')) return 'queued';
        return 'active';
    }
    function scheduleDelivery(task) {
        if (!workCreates.has(task.team)) workCreates.set(task.team, []);
        workCreates.get(task.team).push(task);
    }
    for (const row of order) {
        if (report.checked === 10) break;
        const existing = byRequest.get(row.id) ?? [];
        const plan = plannedRequest(row, existing);
        if (plan && checkedTasks + existing.length + plan.tasks.length > 50) break;
        report.checked++;
        after = row.id;
        if (!plan) {
            report.skipped++;
            continue;
        }
        checkedTasks += existing.length + plan.tasks.length;
        const statuses = [];
        for (const task of existing) {
            const work = workByTask.get(task.id);
            const status = work?.status ?? 'queued';
            if (!work) scheduleDelivery(task);
            if (status !== task.status) taskUpdates.push({ id: task.id, status });
            statuses.push(status);
        }
        for (const { taskKey: key, laneKey: lane, templateKey: template, teamKey: team } of plan.tasks) {
            const task = { key, lane, template, team, requestId: row.id, title: `${row.title.trim()} — ${template}` };
            centralCreates.push(task);
            scheduleDelivery(task);
            statuses.push('queued');
        }
        const status = requestStatus(statuses, plan.lanes);
        if (status === null) report.skipped++;
        else if (status !== row.status) requestUpdates.push({ id: row.id, status });
    }
    if (allCentral.size + centralCreates.length > 1500 ||
        totalWork + [...workCreates.values()].reduce((count, work) => count + work.length, 0) > 1500) fail('NATIVE_RECORD_LIMIT');
    if (!report.checked) {
        output.set('summary', JSON.stringify(report));
        return;
    }

    const nextCursor = JSON.stringify({ baseId: base.id, after, destinations });
    if (nextCursor === control.cursor && !centralCreates.length && !workCreates.size &&
        !taskUpdates.length && !requestUpdates.length) {
        output.set('summary', JSON.stringify(report));
        return;
    }
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const pending = JSON.stringify({
        requests: order.slice(0, report.checked).map(({ id }) => id),
        central: centralCreates.map(({ key }) => key),
        deliveries: [...workCreates].map(([team, work]) => [routes.get(team).table.name, work.map(({ key }) => key)]),
        taskUpdates, requestUpdates,
    });
    if (pending.length > 65000) fail('NATIVE_JOURNAL_LIMIT');
    async function updateControl(values) {
        await state.table.updateRecordsAsync([{ id: control.id, fields: cells(state, values) }]);
    }
    async function verifyOwner() {
        const [fresh] = await rows(state, stateKeys, 1, [control.id]);
        if (fresh?.key !== 'runtime' || fresh.token !== token || fresh.pending !== pending ||
            fresh.cursor !== control.cursor) fail('NATIVE_OVERLAP_DETECTED');
    }
    const [before] = await rows(state, stateKeys, 1, [control.id]);
    if (before?.key !== 'runtime' || before.token || before.pending || before.cursor !== control.cursor) {
        fail('NATIVE_OVERLAP_DETECTED');
    }
    await updateControl({ token, pending });
    await verifyOwner();

    async function createdIds(model, records) {
        const ids = await model.table.createRecordsAsync(records.map((record) => ({ fields: cells(model, record) })));
        if (!Array.isArray(ids) || ids.length !== records.length || new Set(ids).size !== ids.length ||
            ids.some((id) => !isId(id, 'rec'))) fail('NATIVE_WRITE_UNCERTAIN');
        return ids;
    }
    if (centralCreates.length) {
        const createsByKey = new Map(centralCreates.map((task) => [task.key, task]));
        const ids = await createdIds(tasks, centralCreates.map(({ requestId, ...task }) => ({
            ...task, request: [{ id: requestId }], status: 'queued',
        })));
        const created = await rows(tasks, centralKeys, ids.length, ids);
        if (created.length !== ids.length) fail('NATIVE_WRITE_UNCERTAIN');
        for (const row of created) {
            const task = readCentral(row);
            const expected = createsByKey.get(task.key);
            if (!expected || allTaskIds.has(task.id) || task.status !== 'queued' || task.title !== expected.title) {
                fail('NATIVE_WRITE_UNCERTAIN');
            }
            createsByKey.delete(task.key);
            allTaskIds.add(task.id);
            allCentral.set(task.key, task);
        }
        report.tasksCreated = centralCreates.length;
    }
    for (const [team, deliveries] of workCreates) {
        await verifyOwner();
        const work = routes.get(team);
        const intended = new Set(deliveries.map(({ key }) => allCentral.get(key).id));
        const ids = await createdIds(work, deliveries.map(({ key, title }) => ({
            title, task: [{ id: allCentral.get(key).id }], status: 'queued',
        })));
        const created = await rows(work, ['task', 'status'], ids.length, ids);
        if (created.length !== ids.length || created.some(({ task, status }) =>
            !intended.delete(linkedId(task)) || status !== 'queued')) fail('NATIVE_WRITE_UNCERTAIN');
        report.delivered += ids.length;
    }
    await verifyOwner();
    async function updateStatuses(model, updates) {
        if (updates.length) await model.table.updateRecordsAsync(updates.map(({ id, status }) => ({
            id, fields: cells(model, { status }),
        })));
        return updates.length;
    }
    report.taskUpdates = await updateStatuses(tasks, taskUpdates);
    report.requestUpdates = await updateStatuses(requests, requestUpdates);
    await verifyOwner();
    await updateControl({ token: null, pending: null, cursor: nextCursor });
    output.set('summary', JSON.stringify(report));
}
