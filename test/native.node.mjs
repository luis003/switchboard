import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { planInstallation } from '../installation/planner.mjs';
import { buildNativeScript } from '../native/build.mjs';
import { nativeInstallationInput, nativeSeedRecords } from '../native/schema.mjs';

const installation = nativeInstallationInput({ workspaceId: 'wspSynthetic00000', name: 'Synthetic Native' });
const seed = nativeSeedRecords();
const artifact = buildNativeScript();
const executable = new Script(`(async () => {\n${artifact}\n})()`);

function fixture(offset = 0) {
    let sequence = offset;
    const id = (prefix) => prefix + String(++sequence).padStart(14, '0');
    const tables = new Map(installation.packs.flatMap(({ tables }) => tables.map((spec) => [
        spec.name, { spec, id: id('tbl'), name: spec.name, fields: new Map(), records: new Map() },
    ])));
    const controls = {};
    const calls = [];
    const base = { id: id('app'), getTable(name) { return tables.get(name); } };
    for (const table of tables.values()) {
        const { spec } = table;
        for (const field of spec.fields) {
            const target = field.options?.target?.table;
            const linkedTableId = target && [...tables.values()].find(({ spec }) => spec.key === target).id;
            table.fields.set(field.name, { ...field, id: id('fld'), options: linkedTableId ? { linkedTableId } : undefined });
        }
        table.getField = (name) => table.fields.get(name);
        const byId = new Map([...table.fields.values()].map((field) => [field.id, field.name]));
        function writable(fields) {
            return Object.fromEntries(Object.entries(fields).map(([id, value]) => {
                assert.ok(byId.has(id));
                if (table.fields.get(byId.get(id)).type === 'multipleRecordLinks') {
                    assert.equal(value.length, 1);
                    assert.deepEqual(Object.keys(value[0]), ['id']);
                }
                return [byId.get(id), structuredClone(value)];
            }));
        }
        table.selectRecordsAsync = async ({ fields, recordIds }) => {
            calls.push({ action: 'read', table: table.name, fields });
            assert.ok(fields.length > 0);
            assert.ok(fields.every((id) => byId.has(id)));
            const selected = new Set(fields);
            return {
                records: [...table.records].filter(([id]) => !recordIds || recordIds.includes(id)).reverse().map(([id, values]) => ({
                    id,
                    getCellValue(fieldId) {
                        assert.ok(selected.has(fieldId));
                        return structuredClone(values[byId.get(fieldId)] ?? null);
                    },
                })),
            };
        };
        table.createRecordsAsync = async (entries) => {
            calls.push({ action: 'create', table: table.name, count: entries.length });
            assert.ok(entries.length > 0 && entries.length <= 50);
            const ids = entries.map(({ fields }) => {
                const recordId = id('rec');
                table.records.set(recordId, writable(fields));
                return recordId;
            });
            if (controls.failAfter === table.name) throw new Error('Synthetic failure after a successful remote create');
            return ids.reverse();
        };
        table.updateRecordsAsync = async (entries) => {
            calls.push({ action: 'update', table: table.name, count: entries.length });
            assert.ok(entries.length > 0 && entries.length <= 50);
            for (const { id, fields } of entries) {
                assert.ok(table.records.has(id));
                Object.assign(table.records.get(id), writable(fields));
            }
            if (controls.overlap && table.name === 'Switchboard State') {
                for (const row of table.records.values()) row['Run Token'] = 'other-run';
            }
        };
    }
    function add(name, fields) {
        const recordId = id('rec');
        tables.get(name).records.set(recordId, structuredClone(fields));
        return recordId;
    }
    for (const [name, records] of Object.entries(seed)) for (const { fields } of records) add(name, fields);
    const records = (name) => [...tables.get(name).records.values()];
    return {
        base, tables, calls, controls, add, records,
        writes: () => calls.filter(({ action }) => action !== 'read' && action !== 'state'),
        async run() {
            let result;
            await executable.runInNewContext({ base, output: { set(key, value) {
                assert.equal(key, 'summary');
                result = JSON.parse(value);
            } } });
            return result;
        },
    };
}

test('native installer and deterministic artifact use the current base and native SDK alone', async () => {
    const plan = planInstallation(installation);
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.operations.filter(({ kind }) => kind === 'createBase').length, 1);
    const links = plan.operations.filter(({ contract }) => contract?.type === 'multipleRecordLinks');
    assert.equal(links.length, 3);
    assert.equal(artifact, buildNativeScript());
    assert.doesNotMatch(artifact, /https?:\/\/|\b(?:fetch|process|Buffer|require)\b|(?:app|rec|tbl|fld|viw)[A-Za-z0-9]{14}/);
    const first = fixture(100);
    const clone = fixture(900);
    for (const f of [first, clone]) {
        const result = await f.run();
        assert.deepEqual(result, { checked: 1, skipped: 0, tasksCreated: 2, delivered: 2, taskUpdates: 0, requestUpdates: 1 });
        const [requestId] = f.tables.get('Requests').records.keys();
        const byTeam = new Map([...f.tables.get('Tasks').records].map(([id, row]) => [row['Team Key'], { id, row }]));
        for (const [team, name] of [['it', 'IT Work'], ['facilities', 'Facilities Work']]) {
            const { id, row } = byTeam.get(team);
            assert.deepEqual(row.Request, [{ id: requestId }]);
            assert.deepEqual(JSON.parse(row['Task Key']).slice(0, 3), [f.base.id, 'native', requestId]);
            assert.match(row.Title, /^Set up a sample workspace/);
            assert.deepEqual(f.records(name)[0].Task, [{ id }]);
        }
    }
    assert.notEqual(first.records('Tasks')[0]['Task Key'], clone.records('Tasks')[0]['Task Key']);
});

test('team pack schema edits are isolated to the selected team', () => {
    const input = nativeInstallationInput({ workspaceId: 'wspSynthetic00000' });
    const it = input.packs.find(({ key }) => key === 'it').tables[0];
    const facilities = input.packs.find(({ key }) => key === 'facilities').tables[0];
    const expected = structuredClone(facilities);
    it.fields.push({ key: 'assetTag', name: 'Asset Tag', type: 'singleLineText' });
    it.fields.find(({ key }) => key === 'notes').name = 'IT Notes';
    it.fields.find(({ key }) => key === 'task').options.target.table = 'requests';
    assert.deepEqual(facilities, expected);
});

test('updates and reopens request rollups without overwriting team notes, titles or status', async () => {
    const f = fixture();
    await f.run();
    const [request] = f.records('Requests');
    const [it] = f.records('IT Work');
    const [facilities] = f.records('Facilities Work');
    it.Notes = 'Team-owned note';
    it.Title = 'Renamed in IT';
    it.Status = 'done';
    assert.equal((await f.run()).taskUpdates, 1);
    assert.equal(request['Routing Status'], 'active');
    facilities.Status = 'blocked';
    await f.run();
    assert.equal(request['Routing Status'], 'blocked');
    facilities.Status = 'done';
    await f.run();
    assert.equal(request['Routing Status'], 'complete');
    facilities.Status = 'active';
    await f.run();
    assert.equal(request['Routing Status'], 'active');
    const result = await f.run();
    assert.equal(result.tasksCreated + result.delivered + result.taskUpdates + result.requestUpdates, 0);
    assert.equal(it.Notes, 'Team-owned note');
    assert.equal(it.Title, 'Renamed in IT');
    assert.equal(it.Status, 'done');
    assert.equal(f.records('Tasks').length, 2);
});

test('handles a second request type and new planner predicate results without duplicate work', async () => {
    const f = fixture();
    f.add('Requests', { Title: 'Report trouble', 'Request Type': 'equipment-help', Details: 'Screen failed' });
    f.records('Requests')[0].Location = null;
    const result = await f.run();
    assert.equal(result.tasksCreated, 2);
    assert.equal(f.records('Facilities Work').length, 0);
    assert.equal(f.records('IT Work').length, 2);
    f.records('Requests')[0].Location = 'Room 101';
    assert.equal((await f.run()).tasksCreated, 1);
    assert.equal(f.records('Facilities Work').length, 1);
    assert.equal(f.records('IT Work').length, 2);
});

test('blocks mutations for unapproved, malformed or unbound routing configuration', async () => {
    const f = fixture();
    const [row] = f.records('Switchboard Config');
    row.Approved = 'no';
    await assert.rejects(f.run, { message: 'NATIVE_CONFIG_NOT_APPROVED' });
    row.Approved = 'yes';
    row.Definition = '{';
    await assert.rejects(f.run, { message: 'NATIVE_CONFIG_INVALID' });
    const config = JSON.parse(seed['Switchboard Config'][0].fields.Definition);
    config.requestTypes[0].lanes[0].match.push({ field: 'location', op: 'equals', value: 42 });
    row.Definition = JSON.stringify(config);
    await assert.rejects(f.run, { message: 'NATIVE_CONFIG_PREDICATE_TYPE' });
    config.requestTypes[0].lanes[0].match = [];
    config.routes[0].tableName = 'Requests';
    row.Definition = JSON.stringify(config);
    await assert.rejects(f.run, { message: 'NATIVE_TABLE_MISMATCH' });
    assert.equal(f.writes().length, 0);
});

test('rejects unknown, missing, duplicate and foreign work before new business writes', async () => {
    const f = fixture();
    await f.run();
    const writes = f.writes().length;
    const [work] = f.records('IT Work');
    work.Status = 'unknown';
    await assert.rejects(f.run, { message: 'NATIVE_INVALID_TEAM_WORK' });
    work.Status = null;
    await assert.rejects(f.run, { message: 'NATIVE_INVALID_TEAM_WORK' });
    work.Status = 'done';
    const added = f.add('IT Work', work);
    await assert.rejects(f.run, { message: 'NATIVE_DUPLICATE_TEAM_WORK' });
    f.tables.get('IT Work').records.delete(added);
    const [task] = f.records('Tasks');
    task['Task Key'] = task['Task Key'].replace(f.base.id, 'appForeign0000000');
    await assert.rejects(f.run, { message: 'NATIVE_INVALID_CENTRAL_TASK' });
    assert.equal(f.writes().length, writes);
});

test('journals uncertain writes, prevents automatic replay, and reconciles an inspected partial run', async () => {
    const f = fixture();
    f.controls.failAfter = 'IT Work';
    await assert.rejects(f.run, /Synthetic failure/);
    assert.equal(f.records('Tasks').length, 2);
    assert.equal(f.records('IT Work').length, 1);
    assert.equal(f.records('Facilities Work').length, 0);
    const [state] = f.records('Switchboard State');
    assert.ok(state['Run Token']);
    const journal = JSON.parse(state.Pending);
    assert.equal(journal.central.length, 2);
    assert.deepEqual(journal.deliveries.map(([name]) => name), ['IT Work', 'Facilities Work']);
    const writes = f.writes().length;
    await assert.rejects(f.run, { message: 'NATIVE_RECONCILIATION_REQUIRED' });
    assert.equal(f.writes().length, writes);
    f.controls.failAfter = null;
    state['Run Token'] = null;
    state.Pending = null;
    f.records('IT Work')[0].Status = 'active';
    const report = await f.run();
    assert.equal(report.tasksCreated, 0);
    assert.equal(report.delivered, 1);
    assert.equal(f.records('IT Work').length, 1);
    assert.equal(f.records('Facilities Work').length, 1);
    assert.equal(f.records('Requests')[0]['Routing Status'], 'active');
    assert.equal(state.Pending, null);
});

test('fails before business writes when a different run changes the control row', async () => {
    const f = fixture();
    f.controls.overlap = true;
    await assert.rejects(f.run, { message: 'NATIVE_OVERLAP_DETECTED' });
    assert.equal(f.records('Tasks').length, 0);
    assert.deepEqual(f.writes().map(({ table }) => table), ['Switchboard State']);
});

test('bounds per-run work and advances across the request queue', async () => {
    const f = fixture();
    for (let i = 0; i < 12; i++) {
        f.add('Requests', { Title: `Desk ${i}`, 'Request Type': 'workspace-setup', Details: 'Laptop', Location: 'Room' });
    }
    assert.equal((await f.run()).checked, 10);
    assert.equal(f.records('Tasks').length, 20);
    assert.equal((await f.run()).tasksCreated, 6);
    assert.equal(f.records('Tasks').length, 26);
    assert.equal(f.records('Facilities Work').length, 13);
});
