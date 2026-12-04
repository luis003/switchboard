import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planInstallation } from '../installation/planner.mjs';
import { applyInstallation } from '../installation/apply.mjs';
import { exampleInstallation } from '../installation/examples.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function fixture() {
    return {
        version: 1,
        packs: [{ version: 1, key: 'core', revision: 1, placement: 'core', tables: [{ key: 'requests', name: 'Requests', primaryField: 'title', fields: [
            { key: 'title', name: 'Title', type: 'singleLineText' },
            { key: 'details', name: 'Details', type: 'multilineText' },
        ] }], forms: [] }],
        topology: { version: 1, bases: [{ key: 'operations', kind: 'new', name: 'Synthetic', workspaceId: 'wsp00000000000001' }], placements: [{ pack: 'core', base: 'operations' }], extension: 'none' },
        snapshots: [],
    };
}

function fakeClient() {
    let count = 0;
    const id = (prefix) => prefix + String(++count).padStart(14, '0');
    const schemas = new Map();
    const writes = [];
    function table(definition) {
        const fields = definition.fields.map((field) => ({ ...structuredClone(field), id: id('fld') }));
        return { id: id('tbl'), name: definition.name, primaryFieldId: fields[0].id, fields };
    }
    return {
        schemas, writes,
        async getSchema(baseId) { return structuredClone(schemas.get(baseId)); },
        async createBase(workspace, name, definitions) {
            writes.push('base');
            const baseId = id('app');
            const tables = definitions.map(table);
            schemas.set(baseId, { tables });
            return structuredClone({ id: baseId, tables });
        },
        async createTable(baseId, definition) {
            writes.push('table'); const created = table(definition);
            schemas.get(baseId).tables.push(created); return structuredClone(created);
        },
        async createField(baseId, tableId, definition) {
            writes.push('field'); const created = { ...structuredClone(definition), id: id('fld') };
            schemas.get(baseId).tables.find((entry) => entry.id === tableId).fields.push(created);
            return structuredClone(created);
        },
    };
}

async function directory(t) {
    const result = await mkdtemp(join(tmpdir(), 'switchboard-install-test-'));
    t.after(() => rm(result, { recursive: true, force: true }));
    return result;
}

test('additive installation binds actual IDs and upgrades preserve customer fields', async (t) => {
    const input = fixture(); const client = fakeClient(); const stateDirectory = await directory(t);
    const result = await applyInstallation({ input, client, stateDirectory, expectedFingerprint: planInstallation(input).fingerprint });
    assert.equal(result.status, 'schema-installed');
    assert.equal(result.runtimeReady, false);
    assert.deepEqual(client.writes, ['base', 'field']);
    assert.equal(result.manifest.tables[0].fields.length, 2);
    const baseId = result.manifest.bases[0].baseId;
    const liveTable = client.schemas.get(baseId).tables[0];
    liveTable.fields.push({ id: 'fld99999999999999', name: 'Local notes', type: 'multilineText' });
    liveTable.fields[0].name = 'Customer title';
    const next = result.nextInput;
    next.snapshots[0].tables = structuredClone(client.schemas.get(baseId).tables);
    next.packs[0].revision = 2;
    next.packs[0].tables[0].fields.push({ key: 'priority', name: 'Priority', type: 'number', options: { precision: 0 } });
    const upgraded = await applyInstallation({ input: next, client, stateDirectory, expectedFingerprint: planInstallation(next).fingerprint });
    assert.equal(upgraded.manifest.packs[0].revision, 2);
    assert.equal(liveTable.fields.find((field) => field.id === 'fld99999999999999').name, 'Local notes');
    assert.equal(liveTable.fields[0].name, 'Customer title');
    assert.deepEqual(client.writes, ['base', 'field', 'field']);
});

test('review fingerprint mismatch and live drift cause zero writes', async (t) => {
    const input = fixture(); const client = fakeClient(); const stateDirectory = await directory(t);
    await assert.rejects(applyInstallation({ input, client, stateDirectory, expectedFingerprint: 'unapproved' }), { code: 'PLAN_NOT_APPROVED' });
    input.topology.bases = [{ key: 'operations', kind: 'existing', baseId: 'app00000000000001' }];
    input.snapshots = [{ version: 1, baseId: 'app00000000000001', tables: [] }];
    client.schemas.set('app00000000000001', { tables: [{ id: 'tbl00000000000001', name: 'Requests', primaryFieldId: 'fld00000000000001', fields: [{ id: 'fld00000000000001', name: 'Title', type: 'singleLineText' }] }] });
    await assert.rejects(applyInstallation({ input, client, stateDirectory, expectedFingerprint: planInstallation(input).fingerprint }), { code: 'PLAN_STALE' });
    assert.equal(client.writes.length, 0);
});

test('lost write response leaves durable intent and blocks automatic replay', async (t) => {
    const input = fixture(); const client = fakeClient(); const stateDirectory = await directory(t);
    let calls = 0;
    client.createBase = async () => { calls++; throw new Error('secret upstream body'); };
    const args = { input, client, stateDirectory, expectedFingerprint: planInstallation(input).fingerprint };
    await assert.rejects(applyInstallation(args), { code: 'WRITE_REQUIRES_RECONCILIATION' });
    await assert.rejects(applyInstallation(args), { code: 'INSTALLATION_LOCKED' });
    assert.equal(calls, 1);
    assert.equal(await readFile(join(stateDirectory, 'apply.lock'), 'utf8'), '');
});

test('concurrent applies in the same state directory cannot create twice', async (t) => {
    const input = fixture(); const client = fakeClient(); const stateDirectory = await directory(t);
    const args = { input, client, stateDirectory, expectedFingerprint: planInstallation(input).fingerprint };
    const results = await Promise.allSettled([applyInstallation(args), applyInstallation(args)]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(client.writes.filter((kind) => kind === 'base').length, 1);
});

test('shared layout creates local links only after every target table exists', async (t) => {
    const input = exampleInstallation('shared'); const client = fakeClient(); const stateDirectory = await directory(t);
    const result = await applyInstallation({ input, client, stateDirectory, expectedFingerprint: planInstallation(input).fingerprint });
    assert.equal(result.manifest.bases.length, 1);
    assert.equal(result.manifest.tables.length, 3);
    const schema = [...client.schemas.values()][0];
    const coreId = result.manifest.tables.find((table) => table.pack === 'core').tableId;
    const links = schema.tables.flatMap((table) => table.fields).filter((field) => field.type === 'multipleRecordLinks');
    assert.equal(links.length, 2);
    assert.ok(links.every((field) => field.options.linkedTableId === coreId));
});

test('split layout creates separate schema without pretending to execute cross-base links', async (t) => {
    const input = exampleInstallation('split'); const client = fakeClient(); const stateDirectory = await directory(t);
    const result = await applyInstallation({ input, client, stateDirectory, expectedFingerprint: planInstallation(input).fingerprint });
    assert.equal(result.manifest.bases.length, 3);
    assert.equal(result.deliveryContracts.length, 2);
    assert.ok(result.deliveryContracts.every((entry) => entry.kind === 'crossBaseReference' && entry.execution === 'unavailable'));
    assert.equal([...client.schemas.values()].flatMap((schema) => schema.tables).flatMap((table) => table.fields).filter((field) => field.type === 'multipleRecordLinks').length, 0);
    assert.equal(result.runtimeReady, false);
});

test('live CLI requires explicit live input and approval arguments before transport', () => {
    const cli = fileURLToPath(new URL('../installation/apply-cli.mjs', import.meta.url));
    for (const args of [['capture'], ['apply', '--input', 'missing'], ['apply', '--live', '--input', 'missing']]) {
        const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, SWITCHBOARD_AIRTABLE_TOKEN: 'synthetic-secret' } });
        assert.equal(result.status, 1);
        assert.equal(result.stdout, '');
        assert.ok(!result.stderr.includes('synthetic-secret'));
    }
});

test('projected table capacity blocks a 129-table installation before any write', async (t) => {
    const input = fixture();
    input.packs = Array.from({ length: 5 }, (_, packIndex) => ({
        version: 1, key: packIndex === 0 ? 'core' : `pack${packIndex}`, revision: 1, placement: packIndex === 0 ? 'core' : 'shared', forms: [],
        tables: Array.from({ length: packIndex === 4 ? 1 : 32 }, (_, tableIndex) => ({
            key: `table${tableIndex}`, name: `Table ${packIndex} ${tableIndex}`, primaryField: 'title', fields: [{ key: 'title', name: 'Title', type: 'singleLineText' }],
        })),
    }));
    input.topology.placements = input.packs.map((pack) => ({ pack: pack.key, base: 'operations' }));
    const plan = planInstallation(input);
    assert.ok(plan.blockers.some((blocker) => blocker.code === 'PROJECTED_SCHEMA_LIMIT'));
    const client = fakeClient();
    await assert.rejects(applyInstallation({ input, client, stateDirectory: await directory(t), expectedFingerprint: plan.fingerprint }), { code: 'PLAN_BLOCKED' });
    assert.equal(client.writes.length, 0);
    input.packs[3].tables.pop();
    assert.deepEqual(planInstallation(input).blockers, []);
});

test('capacity counts existing customer fields and generated reciprocal links', async (t) => {
    const input = fixture(); const client = fakeClient();
    const initial = await applyInstallation({ input, client, stateDirectory: await directory(t), expectedFingerprint: planInstallation(input).fingerprint });
    const next = initial.nextInput;
    const snapshot = next.snapshots[0];
    const table = snapshot.tables[0];
    while (table.fields.length < 256) {
        const index = table.fields.length;
        table.fields.push({ id: 'fld' + String(9000 + index).padStart(14, '0'), name: `Customer ${index}`, type: 'singleLineText' });
    }
    next.packs.push({ version: 1, key: 'team', revision: 1, placement: 'shared', forms: [], tables: [{
        key: 'work', name: 'Work', primaryField: 'title', fields: [
            { key: 'title', name: 'Title', type: 'singleLineText' },
            { key: 'request', name: 'Request', type: 'multipleRecordLinks', options: { target: { pack: 'core', table: 'requests' }, crossBase: 'reject' } },
        ],
    }] });
    next.topology.placements.push({ pack: 'team', base: 'operations' });
    assert.ok(planInstallation(next).blockers.some((blocker) => blocker.code === 'PROJECTED_SCHEMA_LIMIT'));
    table.fields.pop();
    assert.deepEqual(planInstallation(next).blockers, []);
});
