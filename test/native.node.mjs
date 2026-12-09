import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { planInstallation } from '../installation/planner.mjs';
import { buildNativeScript } from '../native/build.mjs';
import { nativeInstallationInput, nativeSeedRecords, withNativeEvents, withNativeTiming } from '../native/schema.mjs';

const workspaceId = 'wspSynthetic00000';
const installation = nativeInstallationInput({ workspaceId, name: 'Synthetic Native' });
const seed = nativeSeedRecords();
const artifact = buildNativeScript();
const executable = new Script(`(async () => {\n${artifact}\n})()`);

function fixture(offset = 0, installationInput = installation) {
    let sequence = offset;
    const id = (prefix) => prefix + String(++sequence).padStart(14, '0');
    const tables = new Map(installationInput.packs.flatMap(({ tables }) => tables.map((spec) => [
        spec.name, { spec, id: id('tbl'), name: spec.name, fields: new Map(), records: new Map() },
    ])));
    const controls = {};
    const calls = [];
    const overrides = new Map();
    const base = { id: id('app'), getTable(name) { return tables.get(name); } };
    for (const table of tables.values()) {
        for (const field of table.spec.fields) {
            const forward = { ...field, id: id('fld') };
            const target = [...tables.values()].find(({ spec }) => spec.key === field.options?.target.table);
            if (target) {
                const inverse = {
                    name: `Reciprocal ${table.name}`, type: field.type, id: id('fld'),
                    source: { table, field: field.name },
                    options: { linkedTableId: table.id, inverseLinkFieldId: forward.id },
                };
                target.fields.set(inverse.name, inverse);
                forward.options = { linkedTableId: target.id, inverseLinkFieldId: inverse.id };
            }
            table.fields.set(field.name, forward);
        }
    }
    for (const table of tables.values()) {
        const byId = new Map([...table.fields.values()].map((field) => [field.id, field]));
        table.getField = (key) => table.fields.get(key) ?? byId.get(key);
        function writable(fields) {
            return Object.fromEntries(Object.entries(fields).map(([id, value]) => {
                const field = byId.get(id);
                assert.ok(field && !field.source);
                if (field.type === 'multipleRecordLinks') {
                    assert.equal(value.length, 1);
                    assert.deepEqual(Object.keys(value[0]), ['id']);
                }
                return [field.name, structuredClone(value)];
            }));
        }
        table.selectRecordsAsync = async ({ fields, recordIds }) => {
            calls.push({ action: 'read', table: table.name, fields, recordIds });
            assert.ok(fields.length > 0 && fields.every((id) => byId.has(id)));
            if (table.name !== 'Switchboard Config') assert.ok(recordIds?.length > 0);
            const selected = new Set(fields);
            return {
                records: [...table.records].filter(([id]) => !recordIds || recordIds.includes(id)).reverse().map(([id, values]) => ({
                    id,
                    getCellValue(fieldId) {
                        assert.ok(selected.has(fieldId));
                        const { name, source } = byId.get(fieldId);
                        if (source) {
                            const override = overrides.get(`${id}:${name}`);
                            if (override) return structuredClone(override);
                            return [...source.table.records].filter(([, row]) =>
                                row[source.field]?.some((link) => link.id === id))
                                .map(([id, row]) => ({ id, name: row.Title }));
                        }
                        return structuredClone(values[name] ?? null);
                    },
                })),
            };
        };
        table.createRecordsAsync = async (entries) => {
            calls.push({ action: 'create', table: table.name, count: entries.length });
            assert.ok(entries.length > 0 && entries.length <= 25);
            const values = entries.map(({ fields }) => writable(fields));
            if (table.name === 'Tasks' && controls.pause?.requestId === values[0].Request[0].id) {
                controls.pause.entered.resolve();
                await controls.pause.release.promise;
            }
            const ids = values.map((fields) => {
                const recordId = id('rec');
                table.records.set(recordId, fields);
                return recordId;
            });
            if (controls.failAfter === table.name) throw new Error('Synthetic failure after a remote create');
            return ids.reverse();
        };
        table.updateRecordsAsync = async (entries) => {
            calls.push({ action: 'update', table: table.name, count: entries.length });
            assert.ok(entries.length > 0 && entries.length <= 25);
            for (const { id, fields } of entries) {
                assert.ok(table.records.has(id));
                const changes = writable(fields);
                const row = table.records.get(id);
                Object.assign(row, changes);
                if (controls.overlap && table.name === 'Requests' && changes['Routing Run Token']) {
                    row['Routing Run Token'] = 'other-run';
                }
            }
        };
    }
    function add(name, fields) {
        const recordId = id('rec');
        tables.get(name).records.set(recordId, structuredClone(fields));
        return recordId;
    }
    for (const [name, records] of Object.entries(seed)) for (const { fields } of records) add(name, fields);
    const [requestId] = tables.get('Requests').records.keys();
    const records = (name) => [...tables.get(name).records.values()];
    const run = async (input = { event: 'request-created', recordId: requestId }) => {
        let result;
        await executable.runInNewContext({ base, input: { config: () => input }, output: { set(key, value) {
            assert.equal(key, 'summary');
            result = JSON.parse(value);
        } } });
        return result;
    };
    const workEvent = (teamKey) => ({
        event: 'work-status', teamKey,
        recordId: tables.get(teamKey === 'it' ? 'IT Work' : 'Facilities Work').records.keys().next().value,
    });
    return { base, tables, calls, controls, overrides, add, records, requestId, run, workEvent,
        writes: () => calls.filter(({ action }) => action !== 'read') };
}

test('native install and deterministic artifact run with fresh current-base IDs', async () => {
    const plan = planInstallation(installation);
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.operations.filter(({ kind }) => kind === 'createBase').length, 1);
    assert.equal(plan.operations.filter(({ contract }) => contract?.type === 'multipleRecordLinks').length, 3);
    assert.equal(artifact, buildNativeScript());
    assert.doesNotMatch(artifact, /https?:\/\/|\b(?:fetch|process|Buffer|require)\b|(?:app|rec|tbl|fld|viw)[A-Za-z0-9]{14}/);
    const first = fixture(100);
    const clone = fixture(900);
    for (const f of [first, clone]) {
        assert.deepEqual(await f.run(), {
            event: 'request-created', requestId: f.requestId, outcome: 'reconciled',
            tasksCreated: 2, delivered: 2, taskUpdates: 0, requestUpdates: 1,
        });
        const byTeam = new Map([...f.tables.get('Tasks').records].map(([id, row]) => [row['Team Key'], { id, row }]));
        for (const [team, name] of [['it', 'IT Work'], ['facilities', 'Facilities Work']]) {
            const { id, row } = byTeam.get(team);
            assert.deepEqual(row.Request, [{ id: f.requestId }]);
            assert.deepEqual(JSON.parse(row['Task Key']).slice(0, 3), [f.base.id, 'native', f.requestId]);
            assert.match(row.Title, /^Set up a sample workspace/);
            assert.deepEqual(f.records(name)[0].Task, [{ id }]);
        }
        const [request] = f.records('Requests');
        assert.equal(JSON.parse(request['Routing Index']).entries.length, 2);
        assert.equal(request['Routing Run Token'], null);
        const writes = f.writes().length;
        assert.equal((await f.run()).outcome, 'unchanged');
        assert.equal(f.writes().length, writes);
    }
    assert.notEqual(first.records('Tasks')[0]['Task Key'], clone.records('Tasks')[0]['Task Key']);
});

test('event schema upgrade preserves the old State table and adds fields only once', () => {
    const legacy = nativeInstallationInput({ workspaceId });
    legacy.packs[0].revision = 1;
    const { fields } = legacy.packs[0].tables.find(({ key }) => key === 'requests');
    fields.splice(fields.findIndex(({ key }) => key === 'recheck'));
    const oldState = { key: 'state', name: 'Switchboard State', primaryField: 'key',
        fields: [{ key: 'key', name: 'Key', type: 'singleLineText' }] };
    legacy.packs[0].tables.push(oldState);
    const upgraded = withNativeEvents(legacy);
    assert.deepEqual(upgraded.packs[0].tables.at(-1), oldState);
    assert.equal(upgraded.packs[0].revision, 2);
    assert.deepEqual(withNativeEvents(upgraded), upgraded);
    assert.deepEqual(planInstallation(upgraded).blockers, []);
});

test('team pack schema edits are isolated to the selected team', () => {
    const input = nativeInstallationInput({ workspaceId });
    const it = input.packs.find(({ key }) => key === 'it').tables[0];
    const facilities = input.packs.find(({ key }) => key === 'facilities').tables[0];
    const expected = structuredClone(facilities);
    it.fields.push({ key: 'assetTag', name: 'Asset Tag', type: 'singleLineText' });
    it.fields.find(({ key }) => key === 'notes').name = 'IT Notes';
    it.fields.find(({ key }) => key === 'task').options.target.table = 'requests';
    assert.deepEqual(facilities, expected);
});

test('rejects missing and malformed automation inputs before reads', async () => {
    const f = fixture();
    for (const input of [null, {}, { event: 'scheduled', recordId: f.requestId },
        { event: 'request-created', recordId: f.requestId, teamKey: 'it' },
        { event: 'request-recheck', recordId: f.requestId + '\n' },
        { event: 'work-status', recordId: f.requestId }]) {
        await assert.rejects(f.run(input), { message: 'NATIVE_EVENT_INVALID' });
    }
    assert.equal(f.calls.length, 0);
});

test('rechecks only on yes and routes late required data, then clears the field', async () => {
    const f = fixture();
    const [request] = f.records('Requests');
    const event = { event: 'request-recheck', recordId: f.requestId };
    request.Title = null;
    assert.equal((await f.run()).outcome, 'not-ready');
    assert.equal(f.writes().length, 0);
    request.Title = 'Set up a workspace';
    request.Details = null;
    assert.equal((await f.run()).tasksCreated, 1);
    assert.equal(request['Routing Status'], 'blocked');
    assert.equal(f.records('IT Work').length, 0);
    request.Details = 'Loaner laptop';
    request['Recheck Intake'] = 'no';
    const writes = f.writes().length;
    assert.equal((await f.run(event)).outcome, 'recheck-not-requested');
    assert.equal(f.writes().length, writes);
    request['Recheck Intake'] = 'yes';
    assert.equal((await f.run(event)).tasksCreated, 1);
    assert.equal(request['Recheck Intake'], null);
    assert.equal(request['Routing Status'], 'queued');
    assert.equal((await f.run(event)).outcome, 'recheck-not-requested');
    const unready = f.add('Requests', { 'Recheck Intake': 'yes' });
    assert.equal((await f.run({ ...event, recordId: unready })).outcome, 'not-ready');
    assert.equal(f.tables.get('Requests').records.get(unready)['Recheck Intake'], null);
});

test('work events sync and reopen without creating tasks or writing team-owned fields', async () => {
    const f = fixture();
    await f.run();
    const [request] = f.records('Requests');
    const [it] = f.records('IT Work');
    const [facilities] = f.records('Facilities Work');
    const before = f.writes().filter(({ action }) => action === 'create').length;
    it.Notes = 'Team-owned note';
    it.Title = 'Renamed in IT';
    it.Status = 'done';
    assert.equal((await f.run(f.workEvent('it'))).taskUpdates, 1);
    assert.equal(request['Routing Status'], 'active');
    facilities.Status = 'blocked';
    await f.run(f.workEvent('facilities'));
    assert.equal(request['Routing Status'], 'blocked');
    facilities.Status = 'done';
    await f.run(f.workEvent('facilities'));
    assert.equal(request['Routing Status'], 'complete');
    facilities.Status = 'active';
    await f.run(f.workEvent('facilities'));
    assert.equal(request['Routing Status'], 'active');
    assert.equal(f.writes().filter(({ action }) => action === 'create').length, before);
    assert.equal(it.Notes, 'Team-owned note');
    assert.equal(it.Title, 'Renamed in IT');
    assert.equal(it.Status, 'done');

    const [configuration] = f.records('Switchboard Config');
    const definition = JSON.parse(configuration.Definition);
    definition.requestTypes[0].lanes[0].taskTemplates.push('Provide a spare charger');
    configuration.Definition = JSON.stringify(definition);
    const writes = f.writes().length;
    await assert.rejects(f.run(f.workEvent('it')), { message: 'NATIVE_STATUS_REQUIRES_RECHECK' });
    assert.equal(f.writes().length, writes);
});

test('adopts valid existing work when the upgraded request has no committed index', async () => {
    const f = fixture();
    await f.run();
    const [request] = f.records('Requests');
    request['Routing Index'] = null;
    const taskIds = [...f.tables.get('Tasks').records.keys()];
    const workIds = [...f.tables.get('IT Work').records.keys()];
    const report = await f.run();
    assert.equal(report.tasksCreated + report.delivered, 0);
    assert.deepEqual([...f.tables.get('Tasks').records.keys()], taskIds);
    assert.deepEqual([...f.tables.get('IT Work').records.keys()], workIds);
    assert.equal(JSON.parse(request['Routing Index']).entries.length, 2);
});

test('blocks invalid configuration and reciprocal schema before writes', async () => {
    const f = fixture();
    const [row] = f.records('Switchboard Config');
    row.Approved = 'no';
    await assert.rejects(f.run(), { message: 'NATIVE_CONFIG_NOT_APPROVED' });
    row.Approved = 'yes';
    // Draft rows beside the approved one are ignored; two approved rows are ambiguous.
    const configTable = f.tables.get('Switchboard Config');
    configTable.records.set('recDraftRow000001', { ...structuredClone(row), Approved: 'no' });
    configTable.records.set('recDraftRow000002', { ...structuredClone(row), Approved: 'yes' });
    await assert.rejects(f.run(), { message: 'NATIVE_CONFIG_AMBIGUOUS' });
    configTable.records.delete('recDraftRow000002');
    row.Definition = '{';
    await assert.rejects(f.run(), { message: 'NATIVE_CONFIG_INVALID' });
    const config = JSON.parse(seed['Switchboard Config'][0].fields.Definition);
    config.requestTypes[0].lanes[0].match.push({ field: 'location', op: 'equals', value: 42 });
    row.Definition = JSON.stringify(config);
    await assert.rejects(f.run(), { message: 'NATIVE_CONFIG_PREDICATE_TYPE' });
    row.Definition = seed['Switchboard Config'][0].fields.Definition;
    delete f.tables.get('Tasks').getField('Request').options.inverseLinkFieldId;
    await assert.rejects(f.run(), { message: 'NATIVE_INVERSE_LINK_MISSING' });
    assert.equal(f.writes().length, 0);
});

test('rejects cross-team, malformed and missing committed records before new writes', async () => {
    const f = fixture();
    await f.run();
    const writes = f.writes().length;
    const [work] = f.records('IT Work');
    work.Status = 'unknown';
    await assert.rejects(f.run(), { message: 'NATIVE_INVALID_TEAM_WORK' });
    work.Status = null;
    await assert.rejects(f.run(), { message: 'NATIVE_INVALID_TEAM_WORK' });
    work.Status = 'queued';
    const duplicate = f.add('IT Work', work);
    await assert.rejects(f.run(), { message: 'NATIVE_BAD_RECORD_LINK' });
    f.tables.get('IT Work').records.delete(duplicate);
    const original = work.Task;
    work.Task = f.records('Facilities Work')[0].Task;
    await assert.rejects(f.run(), { message: 'NATIVE_INVALID_TEAM_LINK' });
    work.Task = original;
    f.overrides.set(`${f.requestId}:Reciprocal Tasks`, [{ id: 'recMissing0000000' }]);
    await assert.rejects(f.run(), { message: 'NATIVE_MISSING_CENTRAL_TASK' });
    f.overrides.clear();
    f.tables.get('IT Work').records.clear();
    await assert.rejects(f.run(), { message: 'NATIVE_COMMITTED_LINK_MISSING_OR_CHANGED' });
    assert.equal(f.writes().length, writes);
});

test('uncertain writes require inspection before resuming and preserve a pending recheck', async () => {
    const f = fixture();
    const [request] = f.records('Requests');
    request['Recheck Intake'] = 'yes';
    const event = { event: 'request-recheck', recordId: f.requestId };
    f.controls.failAfter = 'IT Work';
    await assert.rejects(f.run(event), /Synthetic failure/);
    assert.equal(f.records('Tasks').length, 2);
    assert.equal(f.records('IT Work').length, 1);
    assert.equal(f.records('Facilities Work').length, 0);
    assert.equal(request['Recheck Intake'], 'yes');
    assert.ok(request['Routing Run Token']);
    const journal = JSON.parse(request['Routing Pending']);
    assert.equal(journal.central.length, 2);
    assert.deepEqual(journal.deliveries.map(([name]) => name), ['IT Work', 'Facilities Work']);
    const writes = f.writes().length;
    await assert.rejects(f.run(event), { message: 'NATIVE_RECONCILIATION_REQUIRED' });
    assert.equal(f.writes().length, writes);
    f.controls.failAfter = null;
    request['Routing Run Token'] = null;
    request['Routing Pending'] = null;
    f.records('IT Work')[0].Status = 'active';
    const report = await f.run(event);
    assert.equal(report.tasksCreated, 0);
    assert.equal(report.delivered, 1);
    assert.equal(f.records('IT Work').length, 1);
    assert.equal(f.records('Facilities Work').length, 1);
    assert.equal(request['Routing Status'], 'active');
    assert.equal(request['Routing Pending'], null);
    assert.equal(request['Recheck Intake'], null);
});

test('concurrent events for different requests proceed while a busy request requires recovery', async () => {
    const f = fixture();
    const other = f.add('Requests', { Title: 'Report trouble', 'Request Type': 'equipment-help', Details: 'Screen failed' });
    f.controls.pause = {
        requestId: f.requestId, entered: Promise.withResolvers(), release: Promise.withResolvers(),
    };
    const active = f.run();
    await f.controls.pause.entered.promise;
    try {
        await assert.rejects(f.run(), { message: 'NATIVE_RECONCILIATION_REQUIRED' });
        assert.equal((await f.run({ event: 'request-created', recordId: other })).tasksCreated, 1);
    } finally {
        f.controls.pause.release.resolve();
        await active;
    }
    assert.equal(f.records('Tasks').length, 3);
});

test('detects a competing token and does not write tasks', async () => {
    const f = fixture();
    f.controls.overlap = true;
    await assert.rejects(f.run(), { message: 'NATIVE_OVERLAP_DETECTED' });
    assert.equal(f.records('Tasks').length, 0);
    assert.ok(f.records('Requests')[0]['Routing Pending']);
});

test('routes one request without loading unrelated, malformed or more than 300 request rows', async () => {
    const f = fixture();
    for (let i = 0; i < 305; i++) f.add('Requests', { Title: `Desk ${i}`, 'Routing Status': 'invalid' });
    assert.equal((await f.run()).tasksCreated, 2);
    assert.ok(f.calls.filter(({ action, table }) => action === 'read' && table === 'Requests')
        .every(({ recordIds }) => recordIds.length === 1 && recordIds[0] === f.requestId));
    assert.equal(f.records('Requests').filter((row) => row['Routing Status'] === 'invalid').length, 305);
});

test('six teams and 25 tasks fit the native query and mutation limits even on expansion', async () => {
    const input = nativeInstallationInput({ workspaceId });
    const moreTeams = ['media', 'supplies', 'security', 'logistics'];
    for (const key of moreTeams) {
        const pack = structuredClone(input.packs[1]);
        pack.key = key;
        pack.tables[0].name = `${key} Work`;
        input.packs.push(pack);
    }
    const f = fixture(0, input);
    const [configuration] = f.records('Switchboard Config');
    const definition = JSON.parse(configuration.Definition);
    definition.routes.push(...moreTeams.map((teamKey) => ({ teamKey, tableName: `${teamKey} Work` })));
    definition.requestTypes[0].lanes = definition.routes.map(({ teamKey }, index) => ({
        key: teamKey, teamKey, enabled: true, requiredFields: [], match: [],
        taskTemplates: Array.from({ length: index === 0 ? 4 : 3 }, (_, task) => `Task ${task + 1}`),
    }));
    configuration.Definition = JSON.stringify(definition);
    assert.equal((await f.run()).delivered, 19);

    for (const lane of definition.requestTypes[0].lanes) {
        lane.taskTemplates.push(`Task ${lane.taskTemplates.length + 1}`);
    }
    configuration.Definition = JSON.stringify(definition);
    f.records('IT Work')[0].Status = 'active';
    const [request] = f.records('Requests');
    request['Recheck Intake'] = 'yes';
    const start = f.calls.length;
    const result = await f.run({ event: 'request-recheck', recordId: f.requestId });
    assert.equal(result.delivered, 6);
    assert.equal(f.records('Tasks').length, 25);
    assert.equal(result.taskUpdates, 1);
    const calls = f.calls.slice(start);
    assert.ok(calls.filter(({ action }) => action === 'read').length <= 30);
    assert.ok(calls.filter(({ action }) => action !== 'read').length <= 15);
});

const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function setDeadlines(f, deadlines) {
    const [row] = f.records('Switchboard Config');
    const definition = JSON.parse(row.Definition);
    if (deadlines === undefined) delete definition.deadlines;
    else definition.deadlines = deadlines;
    row.Definition = JSON.stringify(definition);
}
function withoutTiming(input) {
    const legacy = structuredClone(input);
    const timingNames = new Set(['Due At', 'Routed At', 'Started At', 'Closed At']);
    for (const table of legacy.packs[0].tables) table.fields = table.fields.filter(({ name }) => !timingNames.has(name));
    legacy.packs[0].revision = 2;
    return legacy;
}
function weekdaysBetween(from, to) {
    let count = 0;
    const date = new Date(from);
    while (date.toISOString().slice(0, 10) < to.slice(0, 10)) {
        date.setUTCDate(date.getUTCDate() + 1);
        if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) count++;
    }
    return count;
}

test('stamps routed, started and closed on central tasks and keeps started across a reopen', async () => {
    const f = fixture();
    await f.run();
    const byTeam = () => new Map(f.records('Tasks').map((row) => [row['Team Key'], row]));
    for (const row of byTeam().values()) {
        assert.match(row['Routed At'], iso);
        assert.equal(row['Started At'] ?? null, null);
        assert.equal(row['Closed At'] ?? null, null);
    }
    const [it] = f.records('IT Work');
    it.Status = 'active';
    await f.run(f.workEvent('it'));
    const started = byTeam().get('it')['Started At'];
    assert.match(started, iso);
    assert.ok(started >= byTeam().get('it')['Routed At']);
    assert.equal(byTeam().get('facilities')['Started At'] ?? null, null);
    it.Status = 'done';
    await f.run(f.workEvent('it'));
    assert.match(byTeam().get('it')['Closed At'], iso);
    assert.equal(byTeam().get('it')['Started At'], started);
    it.Status = 'active';
    await f.run(f.workEvent('it'));
    assert.equal(byTeam().get('it')['Closed At'] ?? null, null);
    assert.equal(byTeam().get('it')['Started At'], started);
    // Going straight from queued to done records both start and close.
    const [facilities] = f.records('Facilities Work');
    facilities.Status = 'done';
    await f.run(f.workEvent('facilities'));
    assert.match(byTeam().get('facilities')['Started At'], iso);
    assert.equal(byTeam().get('facilities')['Started At'], byTeam().get('facilities')['Closed At']);
    assert.equal(f.records('Requests')[0]['Due At'] ?? null, null);
});

test('sets Due At once from the request type deadline in business days and backfills routed requests', async () => {
    const f = fixture();
    await f.run();
    const [request] = f.records('Requests');
    assert.equal(request['Due At'] ?? null, null);
    setDeadlines(f, { 'workspace-setup': 3 });
    assert.equal((await f.run()).outcome, 'reconciled');
    const due = request['Due At'];
    assert.match(due, iso);
    assert.ok(![0, 6].includes(new Date(due).getUTCDay()));
    const routed = f.records('Tasks').map((row) => row['Routed At']).sort()[0];
    assert.equal(weekdaysBetween(routed, due), 3);
    const writes = f.writes().length;
    assert.equal((await f.run()).outcome, 'unchanged');
    assert.equal(f.writes().length, writes);
    setDeadlines(f, { 'workspace-setup': 10 });
    request['Recheck Intake'] = 'yes';
    await f.run({ event: 'request-recheck', recordId: f.requestId });
    assert.equal(request['Due At'], due);

    const fresh = fixture(300);
    setDeadlines(fresh, { 'equipment-help': 2 });
    await fresh.run();
    assert.equal(fresh.records('Requests')[0]['Due At'] ?? null, null);
});

test('timing is off unless all four fields exist with the contract type, and deadlines are validated', async () => {
    const legacyInput = withoutTiming(installation);
    const legacy = fixture(500, legacyInput);
    assert.equal((await legacy.run()).outcome, 'reconciled');
    for (const row of legacy.records('Tasks')) assert.equal(Object.hasOwn(row, 'Routed At'), false);
    setDeadlines(legacy, { 'workspace-setup': 2 });
    await assert.rejects(legacy.run(), { message: 'NATIVE_TIMING_FIELDS_MISSING' });

    // A customer field that shares one timing name, or all four names with another type, leaves routing alone.
    for (const mutate of [
        (f) => f.tables.get('Tasks').fields.delete('Closed At'),
        (f) => { f.tables.get('Requests').getField('Due At').type = 'date'; },
    ]) {
        const f = fixture(600);
        mutate(f);
        assert.equal((await f.run()).outcome, 'reconciled');
        for (const row of f.records('Tasks')) assert.equal(Object.hasOwn(row, 'Routed At'), false);
        setDeadlines(f, { 'workspace-setup': 2 });
        await assert.rejects(f.run(), { message: 'NATIVE_TIMING_FIELDS_MISSING' });
    }

    const f = fixture(700);
    for (const deadlines of [[], null, { unknown: 2 }, { 'workspace-setup': 0 }, { 'workspace-setup': 1.5 },
        { 'workspace-setup': 366 }, { 'workspace-setup': '3' }]) {
        setDeadlines(f, deadlines);
        await assert.rejects(f.run(), { message: 'NATIVE_CONFIG_DEADLINE_INVALID' });
    }
    setDeadlines(f, {});
    assert.equal((await f.run()).outcome, 'reconciled');
    assert.equal(f.writes().filter(({ table }) => table === 'Switchboard Config').length, 0);
});

test('tasks already in flight at upgrade keep an empty Started At', async () => {
    const f = fixture();
    await f.run();
    const [it] = f.records('IT Work');
    it.Status = 'active';
    await f.run(f.workEvent('it'));
    const task = f.records('Tasks').find((row) => row['Team Key'] === 'it');
    task['Started At'] = null;
    it.Status = 'done';
    await f.run(f.workEvent('it'));
    assert.equal(task['Started At'], null);
    assert.match(task['Closed At'], iso);
});

test('Due At counts business days from the earliest Routed At, over weekends', async () => {
    for (const [routed, days, due] of [
        ['2026-12-04T17:00:00.000Z', 1, '2026-12-07T17:00:00.000Z'],
        ['2026-12-05T10:00:00.000Z', 1, '2026-12-07T10:00:00.000Z'],
        ['2026-12-04T17:00:00.000Z', 6, '2026-12-14T17:00:00.000Z'],
    ]) {
        const f = fixture();
        await f.run();
        const tasks = f.records('Tasks');
        tasks[0]['Routed At'] = routed;
        tasks[1]['Routed At'] = '2026-12-20T09:00:00.000Z';
        setDeadlines(f, { 'workspace-setup': days });
        const report = await f.run();
        assert.equal(report.requestUpdates, 1);
        assert.equal(f.records('Requests')[0]['Due At'], due);
    }
});

test('timing schema upgrade adds the four fields once without blockers', () => {
    const legacy = withoutTiming(nativeInstallationInput({ workspaceId }));
    const upgraded = withNativeTiming(legacy);
    assert.equal(upgraded.packs[0].revision, nativeInstallationInput({ workspaceId }).packs[0].revision);
    const names = (key) => upgraded.packs[0].tables.find((table) => table.key === key).fields.map(({ name }) => name);
    assert.ok(names('requests').includes('Due At'));
    for (const name of ['Routed At', 'Started At', 'Closed At']) assert.ok(names('tasks').includes(name));
    assert.deepEqual(withNativeTiming(upgraded), upgraded);
    assert.deepEqual(planInstallation(upgraded).blockers, []);
    const conflicting = structuredClone(legacy);
    conflicting.packs[0].tables.find(({ key }) => key === 'tasks').fields.push({ key: 'routed', name: 'Sent At', type: 'singleLineText' });
    assert.throws(() => withNativeTiming(conflicting), { message: 'NATIVE_TIMING_FIELD_CONFLICT' });
});

test('Due At is reserved as a routing input only while timing is installed', async () => {
    const asInput = (f) => {
        const [row] = f.records('Switchboard Config');
        const definition = JSON.parse(row.Definition);
        definition.inputFields.push({ key: 'due', name: 'Due At', type: 'singleLineText' });
        row.Definition = JSON.stringify(definition);
    };
    const tracked = fixture();
    asInput(tracked);
    await assert.rejects(tracked.run(), { message: 'NATIVE_CONFIG_INPUT_INVALID' });
    // A base without Tasks timing fields, where the customer has their own Due At on Requests.
    const customer = withoutTiming(installation);
    customer.packs[0].tables.find(({ key }) => key === 'requests').fields
        .push({ key: 'customerDue', name: 'Due At', type: 'singleLineText' });
    const plain = fixture(800, customer);
    asInput(plain);
    assert.equal((await plain.run()).outcome, 'reconciled');
});
