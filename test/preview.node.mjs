import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createAirtableReader } from '../airtable/client.mjs';
import { createEquipmentFixture, equipmentPackUrl, runEquipmentDemo } from '../airtable/fixtures.mjs';
import { previewRequest } from '../airtable/preview.mjs';

const fixturePack = JSON.parse(await readFile(equipmentPackUrl, 'utf8'));
const preview = (pack, { reader, binding, recordId }) => previewRequest({ reader, binding, recordId, pack });

test('demonstrates partial routing, non-mutating recheck, ID drift, and a separate base copy', async () => {
    const result = await runEquipmentDemo(fixturePack);
    assert.equal(result.mode, 'synthetic-demo');
    assert.deepEqual(result.initial.plan.lanes.map(({ status }) => status), ['ready', 'blocked']);
    assert.deepEqual(result.initial.plan.lanes[1].missingFields, ['breakerLabel']);
    assert.deepEqual(result.initial.plan.tasks.map(({ templateKey }) => templateKey), ['inspect', 'repair']);
    assert.deepEqual(result.recheck.plan.tasks.map(({ templateKey }) => templateKey), ['isolate']);
    assert.equal(result.recheck.plan.lanes[0].existingTaskKeys.length, 2);
    assert.equal(result.renamedField.ok, true);
    assert.equal(result.replacedField.ok, false);
    assert.notEqual(result.copiedBase.creates[0].tableId, result.initial.creates[0].tableId);
    assert.notEqual(result.copiedBase.plan.tasks[0].taskKey, result.initial.plan.tasks[0].taskKey);
    assert.doesNotMatch(JSON.stringify(result), /sample-kettle|sample-staff-room|Sample A1/);
});

test('validates pack and base scope before reading schema or records', async () => {
    const fixture = createEquipmentFixture(fixturePack);
    let reads = 0;
    fixture.reader.getSchema = async () => { reads += 1; };
    const invalidType = structuredClone(fixturePack);
    invalidType.config.requestTypes[0].lanes[1].match[1].value = 'true';
    await assert.rejects(preview(invalidType, fixture), { code: 'PREDICATE_TYPE_MISMATCH' });

    const invalidCoverage = structuredClone(fixturePack);
    invalidCoverage.config.requestTypes.push({ key: 'other', lanes: [{
        key: 'unused', enabled: false, teamKey: 'sample',
        match: [{ field: 'missingField', op: 'present' }], requiredFields: [], taskTemplates: ['check'],
    }] });
    await assert.rejects(preview(invalidCoverage, fixture), { code: 'UNMAPPED_INPUT' });

    const blankConfig = structuredClone(fixturePack);
    blankConfig.config.requestTypes = [];
    await assert.rejects(preview(blankConfig, fixture), { code: 'INVALID_PACK' });
    fixture.binding.version = 2;
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_BINDING_SCOPE' });
    fixture.binding.version = 1;
    fixture.binding.installationId = 'wrong-installation';
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_BINDING_SCOPE' });
    fixture.binding.installationId = fixturePack.config.installationId;
    fixture.reader.baseId = 'appZ0000000000001';
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_BINDING_SCOPE' });
    const baseId = fixture.binding.baseId;
    fixture.binding.baseId = `${baseId}\n`;
    fixture.reader.baseId = fixture.binding.baseId;
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_BINDING_SCOPE' });
    fixture.binding.baseId = baseId;
    fixture.reader.baseId = baseId;
    fixture.recordId = `${fixture.recordId}\n`;
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_RECORD_ID' });
    fixture.recordId = 'recA0000000000001"';
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_RECORD_ID' });
    assert.equal(reads, 0);
});

test('schema drift fails before record queries and wrong request records/types are rejected', async () => {
    const fixture = createEquipmentFixture(fixturePack);
    const rowReader = fixture.reader.listRecords;
    let reads = 0;
    fixture.reader.listRecords = async (options) => {
        reads += 1;
        return rowReader(options);
    };
    const field = fixture.schema.tables[0].fields.find(({ name }) => name === 'Isolated');
    field.type = 'number';
    await assert.rejects(preview(fixturePack, fixture), { code: 'SCHEMA_INCOMPATIBLE' });
    assert.equal(reads, 0);

    field.type = 'checkbox';
    fixture.request.fields[field.id] = 'false';
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_REQUEST' });
    assert.equal(reads, 1);

    delete fixture.request.fields[field.id];
    fixture.request.id = 'recZ0000000000001';
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_REQUEST' });
    assert.equal(reads, 2);
});

test('rejects malformed, crossed, and duplicate Tasks instead of using them to suppress proposals', async () => {
    const fixture = createEquipmentFixture(fixturePack);
    const initial = await preview(fixturePack, fixture);
    const field = fixture.binding.tables.tasks.fields;
    fixture.addProposedTasks(initial.creates);
    const original = structuredClone(fixture.taskRecords);
    for (const mutate of [
        ([task]) => { task.fields[field.requestLink] = []; },
        ([task]) => { task.fields[field.requestId] = 'recZ0000000000001'; },
        ([task]) => { task.fields[field.templateKey] = 'unexpected'; },
        ([task]) => { task.fields[field.laneKey] = 'unexpected'; },
        ([task]) => { task.fields[field.taskKey] = ` ${task.fields[field.taskKey]}`; },
        ([task]) => { delete task.fields[field.teamKey]; },
        ([task, other]) => { other.fields = structuredClone(task.fields); },
        ([task, other]) => { other.id = task.id; },
    ]) {
        mutate(fixture.taskRecords);
        await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_TASK_SNAPSHOT' });
        fixture.taskRecords.splice(0, fixture.taskRecords.length, ...structuredClone(original));
    }
    fixture.taskRecords[0].fields[field.teamKey] = 'former-team';
    const recheck = await preview(fixturePack, fixture);
    assert.deepEqual(recheck.creates, []);
});

test('compares reciprocal links with Tasks found by either stored request identity', async () => {
    const fixture = createEquipmentFixture(fixturePack);
    const initial = await preview(fixturePack, fixture);
    const { requests, tasks } = fixture.binding.tables;
    fixture.addProposedTasks(initial.creates.slice(0, 1));
    const [task] = fixture.taskRecords;
    const goodTask = structuredClone(task.fields);
    const linkId = requests.fields.taskLinks;

    // A blank Request ID must still discover the task by its key, then reject it.
    delete task.fields[tasks.fields.requestId];
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_TASK_SNAPSHOT' });

    // With both stored request fields gone, the key alone still reveals the malformed task.
    delete task.fields[tasks.fields.requestLink];
    delete fixture.request.fields[linkId];
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_TASK_SNAPSHOT' });

    // A task visible only by its reciprocal link cannot be silently omitted from the snapshot.
    task.fields = { ...goodTask };
    delete task.fields[tasks.fields.requestId];
    delete task.fields[tasks.fields.taskKey];
    fixture.request.fields[linkId] = [task.id];
    await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_TASK_SNAPSHOT' });

    task.fields = goodTask;
    const otherRequestId = 'recB0000000000001';
    fixture.taskRecords.push({ id: 'recA0000000000003', fields: {
        [tasks.fields.requestId]: otherRequestId,
        [tasks.fields.requestLink]: [otherRequestId],
        [tasks.fields.taskKey]: JSON.stringify([
            fixturePack.config.tenantId, fixturePack.config.installationId, otherRequestId, 'maintenance', 'inspect',
        ]),
    } });
    const recheck = await preview(fixturePack, fixture);
    assert.deepEqual(recheck.plan.tasks.map(({ templateKey }) => templateKey), ['repair']);
});

test('rejects invalid reciprocal links before listing Tasks', async () => {
    const fixture = createEquipmentFixture(fixturePack);
    const fieldId = fixture.binding.tables.requests.fields.taskLinks;
    const listRecords = fixture.reader.listRecords;
    fixture.reader.listRecords = async (query) => {
        assert.equal(query.tableId, fixture.binding.tables.requests.id);
        return listRecords(query);
    };
    const taskId = 'recA0000000000002';
    for (const links of [null, [taskId, taskId], [taskId + '\n'], new Array(1001).fill(taskId)]) {
        fixture.request.fields[fieldId] = links;
        await assert.rejects(preview(fixturePack, fixture), { code: 'INVALID_TASK_SNAPSHOT' });
    }
});

test('real reader integration uses only scoped GETs, paginates existing tasks, and proposes only create fields', async () => {
    const pack = structuredClone(fixturePack);
    pack.config.tenantId = 'Sample "caf\u00e9" \\ studio';
    pack.config.installationId = 'Facility \u4e00';
    const fixture = createEquipmentFixture(pack);
    const initial = await preview(pack, fixture);
    fixture.addProposedTasks(initial.creates);
    const { requests, tasks } = fixture.binding.tables;
    fixture.request.fields[requests.fields['input.breakerLabel']] = 'Sample A1';
    let now = 0;
    const calls = [];
    const reader = createAirtableReader({
        token: 'synthetic-test-token', baseId: fixture.binding.baseId,
        nowImpl: () => now, sleepImpl: async (ms) => { now += ms; },
        async fetchImpl(url, options) {
            const { pathname, searchParams, hostname } = new URL(url);
            calls.push(pathname);
            assert.equal(hostname, 'api.airtable.com');
            assert.equal(options.method, 'GET');
            assert.equal(options.body, undefined);
            if (pathname.endsWith('/tables')) return Response.json(fixture.schema);
            const tableId = pathname.split('/').at(-1);
            const records = await fixture.reader.listRecords({
                tableId,
                fieldIds: searchParams.getAll('fields[]'),
                filterByFormula: searchParams.get('filterByFormula'),
                maxRecords: tableId === requests.id ? 1 : 1000,
            });
            if (tableId === requests.id) return Response.json({ records });
            return Response.json(searchParams.has('offset') ? { records: records.slice(1) } :
                { records: records.slice(0, 1), offset: 'synthetic-next-page' });
        },
    });
    const result = await preview(pack, { ...fixture, reader });
    assert.equal(calls.length, 4);
    assert.equal(result.creates.length, 1);
    assert.deepEqual(result.creates[0], { tableId: tasks.id, fields: {
        [tasks.fields.taskKey]: result.plan.tasks[0].taskKey,
        [tasks.fields.requestId]: fixture.recordId,
        [tasks.fields.requestLink]: [fixture.recordId],
        [tasks.fields.laneKey]: 'electrical-safety',
        [tasks.fields.templateKey]: 'isolate',
        [tasks.fields.teamKey]: 'safety',
        [tasks.fields.configRevision]: 'equipment-v1',
        [tasks.fields.title]: 'isolate',
    } });
});
