import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAirtableReader } from '../airtable/client.mjs';
import { bindConfiguration, captureDraft, configurationContract } from '../config/airtable.mjs';
import { compileDraft } from '../config/compiler.mjs';

const scope = {
    baseId: 'app00000000000001',
    tenantId: 'sample-tenant',
    installationId: 'sample-installation',
};
const name = 'Synthetic intake configuration';
const id = (prefix, index) => prefix + String(index).padStart(14, '0');

function fixture() {
    const contract = configurationContract();
    let fieldNumber = 0;
    const schema = {
        tables: Object.values(contract.tables).map((table, index) => {
            const fields = Object.values(table.fields).map((field) => ({ ...field, id: id('fld', ++fieldNumber) }));
            const primaryFieldId = fields[0].id;
            fields.push({ id: id('fld', ++fieldNumber), name: 'Unprojected field', type: 'multilineText' });
            return { id: id('tbl', index + 1), name: table.name, primaryFieldId, fields };
        }),
    };
    const binding = bindConfiguration({ ...scope, schema });
    const source = {
        workflows: [{ key: 'equipment', enabled: true }],
        teams: [{ key: 'facilities' }],
        inputs: [
            { key: 'isolated', name: 'Isolated', type: 'checkbox' },
            { key: 'estimate', name: 'Estimate', type: 'number' },
            { key: 'site', name: 'Site', type: 'singleLineText' },
        ],
        lanes: [
            { key: 'check', workflowKey: 'equipment', teamKey: 'facilities', enabled: true },
            { key: 'review', workflowKey: 'equipment', teamKey: 'facilities' },
        ],
        conditions: [
            { key: 'equipment-isolated', laneKey: 'check', fieldKey: 'isolated', op: 'equals', value: 'true' },
            { key: 'cost-threshold', laneKey: 'check', fieldKey: 'estimate', op: 'notEquals', value: '5000' },
            { key: 'sample-site', laneKey: 'check', fieldKey: 'site', op: 'equals', value: '"Sample A1"' },
            { key: 'known-site', laneKey: 'review', fieldKey: 'site', op: 'present' },
        ],
        requirements: [{ key: 'report-site', laneKey: 'check', fieldKey: 'site' }],
        templates: [{ key: 'inspect', laneKey: 'check' }, { key: 'inspect', laneKey: 'review' }],
    };
    let recordNumber = 0;
    const rows = Object.fromEntries(Object.entries(source).map(([key, records]) => [
        key,
        records.map((record) => ({
            id: id('rec', ++recordNumber),
            fields: Object.fromEntries(Object.entries(record).map(([field, value]) => [
                binding.tables[key].fields[field], value,
            ])),
        })),
    ]));
    const events = [];
    const state = { schema, binding, rows, events };
    state.reader = {
        baseId: scope.baseId,
        async getSchema() {
            events.push('schema');
            return state.schema;
        },
        async listRecords(options) {
            events.push(options);
            const key = Object.keys(binding.tables).find((key) => binding.tables[key].id === options.tableId);
            assert.ok(key);
            return rows[key];
        },
    };
    return state;
}

function capture(state, overrides = {}) {
    return captureDraft({ reader: state.reader, name, ...scope, ...overrides });
}

test('declares the fixed tables and preserves schema IDs across renames', () => {
    const contract = configurationContract();
    assert.deepEqual(Object.values(contract.tables).map(({ name }) => name), [
        'IA Workflows', 'IA Teams', 'IA Inputs', 'IA Lanes', 'IA Conditions', 'IA Requirements', 'IA Templates',
    ]);
    assert.deepEqual(contract.tables.conditions.fields.value, { name: 'value', type: 'multilineText' });
    assert.deepEqual(contract.tables.lanes.fields.enabled, { name: 'enabled', type: 'checkbox' });
    const { schema, binding } = fixture();
    assert.deepEqual(Object.keys(binding).sort(), ['baseId', 'installationId', 'tables', 'tenantId', 'version']);
    assert.deepEqual(Object.keys(binding.tables.workflows), ['id', 'fields']);
    contract.tables.teams.fields.key.name = 'wrong';
    for (const table of schema.tables) {
        table.name = 'Renamed ' + table.name;
        table.fields[0].name = 'Renamed key';
    }
    assert.deepEqual(bindConfiguration({ ...scope, schema, previousBinding: binding }), binding);
    assert.throws(() => bindConfiguration({ ...scope, schema }), { code: 'MISSING_NAME' });
});

test('rejects invalid metadata, ambiguous initial names, and schema drift by ID', () => {
    for (const [mutate, code] of [
        [({ tables }) => tables.push(structuredClone(tables[0])), 'DUPLICATE_ID'],
        [({ tables }) => { tables[1].fields[0].id = tables[0].fields[0].id; }, 'DUPLICATE_ID'],
        [({ tables }) => { tables[1].name = tables[0].name; }, 'AMBIGUOUS_NAME'],
        [({ tables }) => { tables[0].fields.at(-1).name = 'key'; }, 'AMBIGUOUS_NAME'],
        [({ tables }) => { tables[0].fields[0].type = 'multilineText'; }, 'INVALID_PRIMARY_FIELD'],
        [({ tables }) => { tables[0].fields[1].type = 'singleLineText'; }, 'TYPE_MISMATCH'],
        [({ tables }) => { tables[4].fields.splice(4, 1); }, 'MISSING_NAME'],
        [({ tables }) => { tables[0].id += '\n'; }, 'INVALID_ID'],
    ]) {
        const { schema } = fixture();
        mutate(schema);
        assert.throws(() => bindConfiguration({ ...scope, schema }), { code });
    }

    for (const mutate of [
        ({ tables }) => { tables[0].id = id('tbl', 99); },
        ({ tables }) => { tables[0].fields[1].id = id('fld', 99); },
    ]) {
        const { schema, binding } = fixture();
        mutate(schema);
        assert.throws(() => bindConfiguration({ ...scope, schema, previousBinding: binding }), { code: 'MISSING_BOUND_ID' });
    }
});

test('rejects wrong-scope, aliased, and inexact bindings before capture performs I/O', async () => {
    for (const [mutate, code] of [
        [(binding) => { binding.baseId = id('app', 2); }, 'SCOPE_MISMATCH'],
        [(binding) => { binding.tenantId = 'other-tenant'; }, 'SCOPE_MISMATCH'],
        [(binding) => { binding.installationId = 'other-installation'; }, 'SCOPE_MISMATCH'],
        [(binding) => { binding.tables.teams.id = binding.tables.workflows.id; }, 'ALIASED_ID'],
        [(binding) => { binding.tables.teams.fields.key = binding.tables.workflows.fields.key; }, 'ALIASED_ID'],
        [(binding) => { binding.tables.teams.fields.extra = id('fld', 99); }, 'INVALID_SHAPE'],
        [(binding) => { binding.tables.extra = binding.tables.workflows; }, 'INVALID_SHAPE'],
        [(binding) => { binding.version = 2; }, 'UNSUPPORTED_VERSION'],
        [(binding) => { binding.tables.teams.id = 'bad'; }, 'INVALID_ID'],
    ]) {
        const state = fixture();
        mutate(state.binding);
        await assert.rejects(capture(state, { binding: state.binding }), { code });
        assert.deepEqual(state.events, []);
    }
});

test('captures both full scans, ignoring row order and decoding typed condition cells', async () => {
    const state = fixture();
    const list = state.reader.listRecords;
    state.reader.listRecords = async (options) => {
        const rows = await list(options);
        return state.events.length > 8 ? [...rows].reverse() : rows;
    };
    const { draft, binding } = await capture(state);
    assert.deepEqual(binding, state.binding);
    const expected = Object.values(binding.tables).map(({ id: tableId, fields }) => ({
        tableId, fieldIds: Object.values(fields), maxRecords: 1000,
    }));
    assert.deepEqual(state.events, ['schema', ...expected, ...expected, 'schema']);
    assert.deepEqual(draft.tables.lanes.map(({ enabled }) => enabled), [true, false]);
    assert.deepEqual(draft.tables.conditions.map(({ value }) => value), [true, 5000, 'Sample A1', undefined]);
    assert.equal(Object.hasOwn(draft.tables.conditions[3], 'value'), false);
    assert.doesNotMatch(JSON.stringify(draft), /rec000000000000/);
    assert.equal(compileDraft(draft).config.requestTypes.length, 1);
});

test('captures every page through the read-only Airtable client without a formula filter', async () => {
    const { schema, rows, binding } = fixture();
    const calls = [];
    let now = 0;
    const reader = createAirtableReader({
        baseId: scope.baseId,
        token: 'synthetic-reader-token',
        nowImpl: () => now,
        sleepImpl: async (ms) => { now += ms; },
        async fetchImpl(url, { method }) {
            calls.push({ url: new URL(url), method });
            if (url.pathname.startsWith('/v0/meta/bases/')) return Response.json(schema);
            const tableId = url.pathname.split('/').at(-1);
            const tableKey = Object.keys(binding.tables).find((key) => binding.tables[key].id === tableId);
            const records = rows[tableKey];
            if (tableKey !== 'inputs') return Response.json({ records });
            if (!url.searchParams.has('offset')) {
                return Response.json({ records: records.slice(0, 1), offset: 'next-page' });
            }
            return Response.json({ records: records.slice(1) });
        },
    });
    const { draft } = await captureDraft({ ...scope, name, reader, binding });
    assert.equal(draft.tables.inputs.length, 3);
    assert.equal(calls.length, 18);
    assert.equal(calls.filter(({ url }) => url.searchParams.has('offset')).length, 2);
    for (const { url, method } of calls) {
        assert.equal(method, 'GET');
        assert.equal(url.origin, 'https://api.airtable.com');
        assert.equal(url.searchParams.has('filterByFormula'), false);
        if (url.pathname.startsWith('/v0/meta/bases/')) {
            assert.equal(url.pathname, '/v0/meta/bases/' + scope.baseId + '/tables');
        } else {
            const table = Object.values(binding.tables).find(({ id }) => url.pathname === '/v0/' + scope.baseId + '/' + id);
            assert.ok(table);
            assert.deepEqual(url.searchParams.getAll('fields[]'), Object.values(table.fields));
            assert.equal(url.searchParams.get('returnFieldsByFieldId'), 'true');
        }
    }
});

test('rejects malformed projections, duplicate records and invalid configuration rows', async () => {
    for (const [mutate, code] of [
        [({ rows }) => { rows.teams[0].id = 'bad'; }, 'INVALID_ID'],
        [({ rows }) => { rows.teams.push(rows.teams[0]); }, 'DUPLICATE_ID'],
        [({ rows }) => { rows.teams.push({ ...rows.teams[0], id: id('rec', 99) }); }, 'DUPLICATE_KEY'],
        [({ rows, binding }) => { rows.teams[0].fields[binding.tables.inputs.fields.key] = 'unmapped'; }, 'UNMAPPED_FIELD'],
        [({ rows, binding }) => { rows.lanes[0].fields[binding.tables.lanes.fields.enabled] = 'true'; }, 'INVALID_CELL'],
        [({ rows, binding }) => { delete rows.lanes[0].fields[binding.tables.lanes.fields.teamKey]; }, 'MISSING_CELL'],
        [({ rows, binding }) => { rows.lanes[1].fields[binding.tables.lanes.fields.teamKey] = 'unknown'; }, 'UNKNOWN_REFERENCE'],
        [({ rows }) => { rows.teams = Array(1001).fill(rows.teams[0]); }, 'INVALID_SHAPE'],
        [({ rows }) => { delete rows.lanes[0]; }, 'INVALID_SHAPE'],
    ]) {
        const state = fixture();
        mutate(state);
        await assert.rejects(capture(state), { code });
    }
});

test('requires a finite JSON scalar for comparisons and an absent value for present', async () => {
    for (const [value, code] of [
        ['Sample A1', 'INVALID_CELL'], ['null', 'INVALID_CELL'], ['{}', 'INVALID_CELL'],
        ['[]', 'INVALID_CELL'], ['1e400', 'INVALID_CELL'],
        ['"true"', 'PREDICATE_TYPE_MISMATCH'],
        [undefined, 'MISSING_CELL'],
    ]) {
        const state = fixture();
        const valueId = state.binding.tables.conditions.fields.value;
        if (value === undefined) delete state.rows.conditions[0].fields[valueId];
        else state.rows.conditions[0].fields[valueId] = value;
        await assert.rejects(capture(state), { code });
    }
    const state = fixture();
    state.rows.conditions[3].fields[state.binding.tables.conditions.fields.value] = '';
    await assert.rejects(capture(state), { code: 'UNEXPECTED_CELL' });
});

test('rejects changes to record identity, projected content, or membership during capture', async () => {
    for (const mutate of [
        ({ rows }) => { rows.teams[0].id = id('rec', 99); },
        ({ rows }) => { rows.teams.pop(); },
        ({ rows, binding }) => { rows.teams[0].fields[binding.tables.teams.fields.key] = 'changed'; },
        ({ rows, binding }) => { rows.lanes[1].fields[binding.tables.lanes.fields.enabled] = false; },
    ]) {
        const state = fixture();
        const list = state.reader.listRecords;
        state.reader.listRecords = (options) => {
            if (state.events.length === 8) mutate(state);
            return list(options);
        };
        await assert.rejects(capture(state), { code: 'CONFIGURATION_CHANGED' });
        assert.equal(state.events.length, 15);
    }
});

test('revalidates schema after stable scans and tolerates rename by ID', async () => {
    for (const [mutate, code] of [
        [({ tables }) => { tables[0].fields[1].type = 'number'; }, 'CONFIGURATION_CHANGED'],
        [({ tables }) => { tables[0].fields[1].id = id('fld', 99); }, 'CONFIGURATION_CHANGED'],
        [({ tables }) => { tables[0].fields[1].name = 'Renamed checkbox'; }, null],
    ]) {
        const state = fixture();
        const read = state.reader.getSchema;
        state.reader.getSchema = () => {
            if (state.events.length === 15) mutate(state.schema);
            return read();
        };
        if (code) await assert.rejects(capture(state), { code });
        else assert.deepEqual((await capture(state)).binding, state.binding);
        assert.equal(state.events.at(-1), 'schema');
        assert.equal(state.events.length, 16);
    }
});
