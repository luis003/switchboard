/** Reconcile a single native Airtable event using the current base's reciprocal links. */
export async function runNative(base, output, contract, planner, resolveConfiguration, eventInput) {
    const events = new Set(['request-created', 'request-recheck', 'work-status']);
    const event = eventInput?.event;
    const statusOnly = event === 'work-status';
    const recheck = event === 'request-recheck';
    const names = statusOnly ? ['event', 'recordId', 'teamKey'] : ['event', 'recordId'];
    if (!eventInput || Array.isArray(eventInput) || typeof eventInput !== 'object' ||
        Reflect.ownKeys(eventInput).length !== names.length || !names.every((name) => Object.hasOwn(eventInput, name)) ||
        !events.has(event) || typeof eventInput.recordId !== 'string' || eventInput.recordId.length !== 17 ||
        !/^rec[A-Za-z0-9]{14}$/.test(eventInput.recordId) || (statusOnly &&
        (typeof eventInput.teamKey !== 'string' || !eventInput.teamKey || eventInput.teamKey.length > 128 ||
            eventInput.teamKey.trim() !== eventInput.teamKey))) {
        throw new Error('NATIVE_EVENT_INVALID');
    }
    const { recordId, teamKey } = eventInput;
    const api = await resolveConfiguration(base, contract, planner.validateConfig);
    const { fail, isId, rows, cells, linkIds, linkedId, config, types, requests, tasks, routes,
        inputs, childStatuses, parentStatuses, timingKeys, deadlines } = api;
    const timing = timingKeys.tasks.length > 0;
    const inputKeys = [...inputs.values()].map(({ projectionKey }) => projectionKey);
    const requestKeys = ['title', 'type', 'status', 'recheck', 'token', 'pending', 'index', 'tasks', ...inputKeys,
        ...timingKeys.requests];
    const centralKeys = ['title', 'key', 'lane', 'template', 'team', 'status', 'request',
        ...timingKeys.tasks,
        ...[...routes.keys()].map((team) => `work.${team}`)];
    const teamKeys = ['task', 'status'];
    const limit = 25;
    const now = new Date();
    const stamp = now.toISOString();
    // Deadlines count business days (Monday to Friday, UTC) from the earliest Routed At of the request's tasks.
    function dueAt(days, current) {
        const routed = [...current.values()].map(({ task }) => task.routed)
            .filter((value) => typeof value === 'string' && !Number.isNaN(Date.parse(value))).sort();
        const date = new Date(routed.length ? Date.parse(routed[0]) : now.getTime());
        for (let left = days; left > 0;) {
            date.setUTCDate(date.getUTCDate() + 1);
            const day = date.getUTCDay();
            if (day !== 0 && day !== 6) left--;
        }
        return date.toISOString();
    }
    const readOne = async (model, keys, id, code) => {
        const [row] = await rows(model, keys, 1, [id]);
        if (!row) fail(code);
        return row;
    };

    let requestId = recordId;
    let sourceTaskId;
    if (statusOnly) {
        const work = routes.get(teamKey);
        if (!work) fail('NATIVE_EVENT_TEAM_UNKNOWN');
        const source = await readOne(work, teamKeys, recordId, 'NATIVE_EVENT_WORK_MISSING');
        sourceTaskId = linkedId(source.task);
        const task = await readOne(tasks, ['request', 'team'], sourceTaskId, 'NATIVE_EVENT_TASK_MISSING');
        if (task.team !== teamKey) fail('NATIVE_EVENT_TEAM_MISMATCH');
        requestId = linkedId(task.request);
    }

    const readRequest = () => readOne(requests, requestKeys, requestId, 'NATIVE_REQUEST_NOT_FOUND');
    const request = await readRequest();
    const report = { event, requestId, outcome: 'reconciled', tasksCreated: 0, delivered: 0, taskUpdates: 0, requestUpdates: 0 };
    function finish(outcome = 'reconciled') {
        output.set('summary', JSON.stringify({ ...report, outcome }));
    }
    if (recheck && request.recheck !== 'yes') {
        finish('recheck-not-requested');
        return;
    }
    if (request.token || request.pending) fail('NATIVE_RECONCILIATION_REQUIRED');
    if (request.status !== null && !parentStatuses.has(request.status)) fail('NATIVE_INVALID_REQUEST_STATUS');

    const templates = new Map(types.get(request.type)?.lanes.flatMap((lane) => lane.taskTemplates.map((template) => [
        JSON.stringify([lane.key, template]), lane.teamKey,
    ])));
    function validateTask(row) {
        const team = templates.get(JSON.stringify([row.lane, row.template]));
        const key = JSON.stringify([base.id, 'native', requestId, row.lane, row.template]);
        if (linkedId(row.request) !== requestId || !team || row.team !== team || row.key !== key ||
            typeof row.title !== 'string' || !row.title.trim() || !childStatuses.has(row.status)) {
            fail('NATIVE_INVALID_CENTRAL_TASK');
        }
        return row;
    }

    function readIndex(value) {
        if (value === null) return [];
        if (typeof value !== 'string' || value.length > 65000) fail('NATIVE_INDEX_INVALID');
        let index;
        try { index = JSON.parse(value); } catch { fail('NATIVE_INDEX_INVALID'); }
        if (!index || index.version !== 1 || !Array.isArray(index.entries) || index.entries.length > limit) {
            fail('NATIVE_INDEX_INVALID');
        }
        const keys = new Set();
        for (const entry of index.entries) {
            if (!entry || typeof entry.key !== 'string' || keys.has(entry.key) ||
                !isId(entry.taskId, 'rec') || !isId(entry.workId, 'rec') || !isId(entry.tableId, 'tbl') ||
                typeof entry.team !== 'string') fail('NATIVE_INDEX_INVALID');
            keys.add(entry.key);
        }
        return index.entries;
    }
    const committed = readIndex(request.index);

    async function inspect(parent) {
        const taskIds = linkIds(parent.tasks, limit);
        const central = await rows(tasks, centralKeys, taskIds.length, taskIds);
        if (central.length !== taskIds.length) fail('NATIVE_MISSING_CENTRAL_TASK');
        const graph = new Map();
        const expectedWork = new Map([...routes.keys()].map((team) => [team, new Map()]));
        for (const row of central) {
            const task = validateTask(row);
            if (graph.has(task.key)) fail('NATIVE_DUPLICATE_TASK_KEY');
            const member = { task, work: null };
            graph.set(task.key, member);
            for (const [team, expected] of expectedWork) {
                const [workId] = linkIds(task[`work.${team}`], 1);
                if (!workId) continue;
                if (team !== task.team || expected.has(workId)) fail('NATIVE_INVALID_TEAM_LINK');
                expected.set(workId, member);
            }
        }
        for (const [team, expected] of expectedWork) {
            const work = routes.get(team);
            const records = await rows(work, teamKeys, expected.size, [...expected.keys()]);
            if (records.length !== expected.size) fail('NATIVE_MISSING_TEAM_WORK');
            for (const row of records) {
                const member = expected.get(row.id);
                if (linkedId(row.task) !== member.task.id || !childStatuses.has(row.status)) fail('NATIVE_INVALID_TEAM_WORK');
                member.work = row;
            }
        }
        for (const entry of committed) {
            const member = graph.get(entry.key);
            if (member?.task.id !== entry.taskId || member.task.team !== entry.team ||
                routes.get(entry.team)?.table.id !== entry.tableId || member.work?.id !== entry.workId) {
                fail('NATIVE_COMMITTED_LINK_MISSING_OR_CHANGED');
            }
        }
        for (const { task, work } of graph.values()) {
            if (!work && task.status !== 'queued') fail('NATIVE_MISSING_TEAM_WORK');
        }
        return graph;
    }

    const graph = await inspect(request);
    if (statusOnly && ![...graph.values()].some(({ task, work }) => task.id === sourceTaskId && work?.id === recordId)) {
        fail('NATIVE_EVENT_WORK_NOT_LINKED');
    }
    function planRequest() {
        if (typeof request.title !== 'string' || !request.title.trim() || request.title.length > 240 ||
            !types.has(request.type)) return null;
        const fields = {};
        for (const [key, { projectionKey, type }] of inputs) {
            const value = request[projectionKey];
            if (value === null && type !== 'boolean') continue;
            const projected = value === null ? false : value;
            if (typeof projected !== type) return null;
            Object.defineProperty(fields, key, { value: projected, enumerable: true });
        }
        try {
            return planner.planIntake(config, {
                tenantId: base.id, installationId: 'native', requestId, typeKey: request.type, fields,
            }, [...graph.keys()]);
        } catch { return null; }
    }
    const plan = planRequest();
    if (!plan && statusOnly) fail('NATIVE_STATUS_REQUIRES_RECHECK');
    const missingTeam = [...graph.values()].filter(({ work }) => !work).map(({ task }) => task);
    if (statusOnly && (plan.tasks.length || missingTeam.length)) fail('NATIVE_STATUS_REQUIRES_RECHECK');
    if (graph.size + (plan?.tasks.length ?? 0) > limit) fail('NATIVE_RECORD_LIMIT');

    function summarize(current) {
        const entries = [];
        const taskUpdates = [];
        const statuses = [];
        for (const { task, work } of current.values()) {
            if (!work) fail('NATIVE_MISSING_TEAM_WORK');
            entries.push({
                key: task.key, taskId: task.id, team: task.team, tableId: routes.get(task.team).table.id, workId: work.id,
            });
            statuses.push(work.status);
            if (task.status !== work.status) {
                const update = { id: task.id, status: work.status };
                if (timing) {
                    // Only a move out of queued is a start; tasks already in flight at upgrade stay unstamped.
                    if (task.status === 'queued' && work.status !== 'queued' && !task.started) update.started = stamp;
                    if (work.status === 'done' && !task.closed) update.closed = stamp;
                    if (work.status !== 'done' && task.closed) update.closed = null;
                }
                taskUpdates.push(update);
            }
        }
        entries.sort((left, right) => left.key < right.key ? -1 : 1);
        let status = null;
        if (statuses.includes('blocked') || plan.lanes.some(({ status }) => status === 'blocked')) status = 'blocked';
        else if (statuses.length) {
            if (statuses.every((value) => value === 'done')) status = 'complete';
            else if (statuses.every((value) => value === 'queued')) status = 'queued';
            else status = 'active';
        }
        const due = timing && entries.length && !request.due && deadlines.has(request.type)
            ? dueAt(deadlines.get(request.type), current) : null;
        return { taskUpdates, status, due, index: entries.length ? JSON.stringify({ version: 1, entries }) : null };
    }

    async function updateRequest(values) {
        await requests.table.updateRecordsAsync([{ id: requestId, fields: cells(requests, values) }]);
    }
    function routingInputs(row) {
        return JSON.stringify(['title', 'type', 'status', 'recheck', 'index', ...inputKeys].map((key) => row[key]));
    }
    if (!plan) {
        if (recheck) {
            if (JSON.stringify(await readRequest()) !== JSON.stringify(request)) fail('NATIVE_OVERLAP_DETECTED');
            await updateRequest({ recheck: null });
        }
        finish('not-ready');
        return;
    }

    const centralCreates = plan.tasks.map(({ taskKey: key, laneKey: lane, templateKey: template, teamKey: team }) => ({
        key, lane, template, team, title: `${request.title.trim()}: ${template}`,
    }));
    const workCreates = new Map();
    for (const task of [...missingTeam, ...centralCreates]) {
        if (!workCreates.has(task.team)) workCreates.set(task.team, []);
        workCreates.get(task.team).push(task.key);
    }
    if (!centralCreates.length && !workCreates.size) {
        const snapshot = summarize(graph);
        if (!recheck && !snapshot.taskUpdates.length && !snapshot.due && snapshot.index === request.index &&
            (snapshot.status === null || snapshot.status === request.status)) {
            finish(graph.size ? 'unchanged' : 'no-eligible-tasks');
            return;
        }
    }

    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const intent = {
        event, phase: 'dispatch', central: centralCreates.map(({ key }) => key),
        deliveries: [...workCreates].map(([team, keys]) => [routes.get(team).table.name, keys]),
    };
    let pending = JSON.stringify(intent);
    if (pending.length > 65000) fail('NATIVE_JOURNAL_LIMIT');
    if (JSON.stringify(await readRequest()) !== JSON.stringify(request)) fail('NATIVE_OVERLAP_DETECTED');
    await updateRequest({ token, pending });

    const assertOwner = (row) => {
        if (row.token !== token || row.pending !== pending || routingInputs(row) !== routingInputs(request)) {
            fail('NATIVE_OVERLAP_DETECTED');
        }
    };
    const verifyOwner = async () => { assertOwner(await readRequest()); };
    await verifyOwner();
    async function createdIds(model, records) {
        const ids = await model.table.createRecordsAsync(records.map((record) => ({ fields: cells(model, record) })));
        if (!Array.isArray(ids) || ids.length !== records.length || new Set(ids).size !== ids.length ||
            ids.some((id) => !isId(id, 'rec'))) fail('NATIVE_WRITE_UNCERTAIN');
        return ids;
    }

    const expectedTasks = new Map([...graph].map(([key, { task }]) => [key, task]));
    if (!statusOnly && centralCreates.length) {
        const expected = new Map(centralCreates.map((task) => [task.key, task]));
        const ids = await createdIds(tasks, centralCreates.map((task) => ({
            ...task, request: [{ id: requestId }], status: 'queued', ...(timing ? { routed: stamp } : {}),
        })));
        const created = await rows(tasks, centralKeys, ids.length, ids);
        if (created.length !== ids.length) fail('NATIVE_WRITE_UNCERTAIN');
        for (const row of created) {
            const task = validateTask(row);
            if (expected.get(task.key)?.title !== task.title || task.status !== 'queued') fail('NATIVE_WRITE_UNCERTAIN');
            expected.delete(task.key);
            expectedTasks.set(task.key, task);
        }
        report.tasksCreated = ids.length;
    }
    const expectedWorkIds = new Map();
    if (!statusOnly) {
        for (const [team, keys] of workCreates) {
            await verifyOwner();
            const ids = await createdIds(routes.get(team), keys.map((key) => {
                const task = expectedTasks.get(key);
                return { title: task.title, task: [{ id: task.id }], status: 'queued' };
            }));
            expectedWorkIds.set(team, new Set(ids));
            report.delivered += ids.length;
        }
    }
    const fresh = await readRequest();
    assertOwner(fresh);
    const current = await inspect(fresh);
    if (current.size !== expectedTasks.size ||
        [...expectedTasks].some(([key, task]) => current.get(key)?.task.id !== task.id) ||
        [...graph].some(([key, { work }]) => work && current.get(key)?.work?.id !== work.id)) {
        fail('NATIVE_GRAPH_CHANGED');
    }
    for (const [team, keys] of workCreates) {
        const ids = expectedWorkIds.get(team);
        if (keys.some((key) => !ids.delete(current.get(key)?.work?.id))) fail('NATIVE_WRITE_UNCERTAIN');
    }
    const { taskUpdates, status, due, index } = summarize(current);
    const statusChanged = status !== null && status !== request.status;
    await verifyOwner();
    pending = JSON.stringify({
        ...intent, phase: 'status', taskUpdates, requestStatus: statusChanged ? status : null, requestDue: due,
    });
    if (pending.length > 65000 || (index?.length ?? 0) > 65000) fail('NATIVE_JOURNAL_LIMIT');
    await updateRequest({ pending });
    await verifyOwner();
    if (taskUpdates.length) {
        await tasks.table.updateRecordsAsync(taskUpdates.map(({ id, ...values }) => ({ id, fields: cells(tasks, values) })));
        report.taskUpdates = taskUpdates.length;
    }
    await verifyOwner();
    await updateRequest({
        token: null, pending: null, index, ...(recheck ? { recheck: null } : {}), ...(statusChanged ? { status } : {}),
        ...(due ? { due } : {}),
    });
    report.requestUpdates = Number(statusChanged || Boolean(due));
    finish(!current.size && status === null ? 'no-eligible-tasks' : 'reconciled');
}
