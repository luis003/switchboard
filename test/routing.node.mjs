import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exampleInstallation } from '../installation/examples.mjs';
import { planInstallation } from '../installation/planner.mjs';
import { createRoutingClient } from '../routing/client.mjs';
import { runRouting } from '../routing/run.mjs';
import { routingBindingFromManifest, withRoutingSchema } from '../routing/schema.mjs';

function id(prefix, sequence) { return prefix + String(sequence).padStart(14, '0'); }

async function fixture(t) {
    const stateDirectory = await mkdtemp(join(tmpdir(), 'switchboard-routing-'));
    t.after(() => rm(stateDirectory, { recursive: true, force: true }));
    const schemaInput = exampleInstallation('split');
    schemaInput.topology.bases = schemaInput.topology.bases.filter(({ key }) => key !== 'it');
    schemaInput.topology.placements.find(({ pack }) => pack === 'it').base = 'intake';
    const schema = withRoutingSchema(schemaInput);
    const manifest = {
        bases: schema.topology.bases.map(({ key }, index) => ({ key, baseId: id('app', index) })),
        tables: [],
    };
    let fieldNumber = 0;
    for (const pack of schema.packs) {
        const { base } = schema.topology.placements.find((entry) => entry.pack === pack.key);
        for (const table of pack.tables) {
            const fields = table.fields.map(({ key, name, type }) => ({
                field: key, fieldId: id('fld', ++fieldNumber), contract: { name, type },
            }));
            manifest.tables.push({ pack: pack.key, table: table.key, base, tableId: id('tbl', manifest.tables.length), fields });
        }
    }
    const sourceViews = { it: id('viw', 0), facilities: id('viw', 1) };
    const binding = routingBindingFromManifest(manifest, sourceViews);
    const [it, facilities] = binding.routes;
    const request = {
        tenantId: 'tenant', installationId: 'install', requestId: id('rec', 1), typeKey: 'service',
        fields: { enabled: true },
    };
    const config = {
        version: 1, revision: 'v1', tenantId: request.tenantId, installationId: request.installationId,
        requestTypes: [{ key: request.typeKey, lanes: binding.routes.map(({ teamKey }) => ({
            key: teamKey, teamKey, enabled: true, match: [], requiredFields: [], taskTemplates: ['inspect'],
        })) }],
    };
    const input = { binding, config, request };
    const rows = new Map(manifest.tables.map(({ tableId }) => [tableId, []]));
    const { tasks, requests } = binding.central;
    const requestRow = { id: request.requestId, fields: {} };
    const otherRequest = { id: id('rec', 2), fields: { [requests.fields.routingStatus]: 'queued' } };
    rows.get(requests.tableId).push(requestRow, otherRequest);
    const calls = [];
    const controls = { visible: new Set(Object.keys(sourceViews)) };
    let recordNumber = 100;
    const fetchImpl = async (url, { method, body, headers, redirect }) => {
        assert.equal(url.origin, 'https://api.airtable.com');
        assert.equal(redirect, 'error');
        assert.equal(headers.Authorization, 'Bearer synthetic-token');
        const [, , first, second, third] = url.pathname.split('/');
        const params = url.searchParams;
        if (first === 'meta') {
            const base = manifest.bases.find(({ baseId }) => baseId === third).key;
            calls.push({ method, base });
            return Response.json({ tables: manifest.tables.filter((table) => table.base === base).map(({
                tableId, fields,
            }) => ({
                id: tableId, fields: fields.map(({ fieldId, contract }) => ({ id: fieldId, ...contract })),
                views: tableId === tasks.tableId && !controls.invalidViews
                    ? Object.values(sourceViews).map((id) => ({ id, type: controls.viewType ?? 'grid' })) : [],
            })) });
        }
        const table = manifest.tables.find(({ tableId }) => tableId === second);
        assert.equal(manifest.bases.find(({ key }) => key === table.base).baseId, first);
        const view = params.get('view');
        if (method === 'GET') {
            const fieldIds = params.getAll('fields[]');
            calls.push({ method, table: second, view, fieldIds });
            assert.ok(params.get('filterByFormula').includes(request.requestId));
            assert.equal(params.get('returnFieldsByFieldId'), 'true');
            let records = rows.get(second);
            if (second === requests.tableId) records = records.filter(({ id }) => id === request.requestId);
            else {
                const requestField = table.fields.find(({ field }) => field === 'requestId').fieldId;
                records = records.filter(({ fields }) => fields[requestField] === request.requestId);
            }
            if (view) {
                assert.equal(second, tasks.tableId);
                const team = Object.keys(sourceViews).find((team) => sourceViews[team] === view);
                assert.ok(team);
                records = controls.visible.has(team) ? records.filter(({ fields }) =>
                    fields[tasks.fields.teamKey] === team || controls.overlap) : [];
            }
            return Response.json({ records: records.map(({ id, fields }) => ({
                id, fields: Object.fromEntries(Object.entries(fields).filter(([key]) => fieldIds.includes(key))),
            })) });
        }
        const { records, typecast, returnFieldsByFieldId } = JSON.parse(body);
        assert.equal(typecast, false);
        assert.equal(returnFieldsByFieldId, true);
        assert.equal(records.length, 1);
        const [change] = records;
        calls.push({ method, table: second, fields: change.fields });
        let record;
        if (method === 'POST') {
            record = { id: id('rec', ++recordNumber), fields: change.fields };
            rows.get(second).push(record);
        } else {
            record = rows.get(second).find(({ id }) => id === change.id);
            Object.assign(record.fields, change.fields);
        }
        if (controls.loseResponse === second) throw new Error('simulated failure after the remote write');
        return Response.json({ records: [record] });
    };
    const client = createRoutingClient({ token: 'synthetic-token', fetchImpl, sleepImpl: async () => {} });
    return {
        input, stateDirectory, rows, calls, controls, it, facilities, tasks, requests, requestRow, otherRequest,
        run: () => runRouting(input, { client, stateDirectory }),
        writes: () => calls.filter(({ method }) => method !== 'GET'),
    };
}

test('routing schema helper is additive, idempotent and produces a valid installation plan', () => {
    const original = exampleInstallation();
    const schema = withRoutingSchema(original);
    assert.deepEqual(withRoutingSchema(schema), schema);
    assert.equal(original.packs[0].tables.length, 1);
    assert.deepEqual(planInstallation(schema).blockers, []);
    const originalFields = original.packs[1].tables[0].fields;
    assert.deepEqual(schema.packs[1].tables[0].fields.slice(0, originalFields.length), originalFields);
});

test('routes only visible tasks and reconciles both teams independently of current view membership', async (t) => {
    const f = await fixture(t);
    f.controls.visible.delete('facilities');
    assert.deepEqual(await f.run(), {
        version: 1, mode: 'request-routing', requestId: f.input.request.requestId, status: 'queued',
        createdTasks: 2, delivered: 1, synchronized: 0, waitingForView: 1,
    });
    assert.equal(f.rows.get(f.facilities.tableId).length, 0);
    f.controls.visible.add('facilities');
    f.controls.visible.delete('it');
    const [itTask] = f.rows.get(f.it.tableId);
    itTask.fields[f.it.fields.status] = 'done';
    itTask.fields[fldNote] = 'team-owned note';
    assert.equal((await f.run()).status, 'active');
    assert.equal(f.rows.get(f.it.tableId).length, 1);
    assert.equal(itTask.fields[fldNote], 'team-owned note');
    assert.ok(!f.calls.filter(({ method, table }) => method === 'GET' && table === f.it.tableId)
        .some(({ fieldIds }) => fieldIds.includes(fldNote)));

    const [facilityTask] = f.rows.get(f.facilities.tableId);
    f.controls.visible.clear();
    facilityTask.fields[f.facilities.fields.status] = 'blocked';
    assert.equal((await f.run()).status, 'blocked');
    facilityTask.fields[f.facilities.fields.status] = 'done';
    assert.equal((await f.run()).status, 'complete');
    const writes = f.writes().length;
    assert.equal((await f.run()).status, 'complete');
    assert.equal(f.writes().length, writes);
    facilityTask.fields[f.facilities.fields.status] = 'active';
    assert.equal((await f.run()).status, 'active');
    assert.equal(f.otherRequest.fields[f.requests.fields.routingStatus], 'queued');
});

const fldNote = id('fld', 999);

test('new lanes after a config revision preserve prior identities and reopen the aggregate', async (t) => {
    const f = await fixture(t);
    await f.run();
    for (const route of f.input.binding.routes) f.rows.get(route.tableId)[0].fields[route.fields.status] = 'done';
    assert.equal((await f.run()).status, 'complete');
    const original = f.rows.get(f.tasks.tableId).map(({ id }) => id);
    f.input.config.revision = 'v2';
    f.input.config.requestTypes[0].lanes[0].taskTemplates.push('late-work');
    assert.equal((await f.run()).status, 'active');
    assert.deepEqual(f.rows.get(f.tasks.tableId).slice(0, 2).map(({ id }) => id), original);
    assert.equal(f.rows.get(f.it.tableId).length, 2);
    f.input.config.requestTypes[0].lanes[0].teamKey = 'facilities';
    await assert.rejects(f.run, { code: 'TASK_TEAM_MISMATCH' });
});

test('fails closed before new writes for a missing view or misrouted view row', async (t) => {
    const f = await fixture(t);
    f.controls.invalidViews = true;
    await assert.rejects(f.run, { code: 'SOURCE_VIEW_NOT_IN_TASKS_TABLE' });
    assert.equal(f.writes().length, 0);
    f.controls.invalidViews = false;
    f.controls.viewType = 'form';
    await assert.rejects(f.run, { code: 'SOURCE_VIEW_NOT_GRID' });
    assert.equal(f.writes().length, 0);
    delete f.controls.viewType;
    f.controls.overlap = true;
    await assert.rejects(f.run, { code: 'SOURCE_VIEW_TEAM_MISMATCH' });
    assert.equal(f.writes().length, 2);
    assert.equal(f.rows.get(f.it.tableId).length, 0);
    assert.equal(f.rows.get(f.facilities.tableId).length, 0);
    assert.deepEqual(f.requestRow.fields, {});
});

test('missing or unknown team status, duplicate key or foreign scope prevents rollup writes', async (t) => {
    const f = await fixture(t);
    await f.run();
    const writes = f.writes().length;
    const teamRows = f.rows.get(f.it.tableId);
    const first = teamRows[0];
    const { status, taskKey } = f.it.fields;
    delete first.fields[status];
    await assert.rejects(f.run, { code: 'INVALID_TASK_STATUS' });
    first.fields[status] = 'finished';
    await assert.rejects(f.run, { code: 'INVALID_TASK_STATUS' });
    first.fields[status] = 'done';
    teamRows.push({ id: id('rec', 900), fields: { ...first.fields } });
    await assert.rejects(f.run, { code: 'DUPLICATE_TASK_KEY' });
    teamRows.pop();
    first.fields[taskKey] = first.fields[taskKey].replace('tenant', 'other-tenant');
    await assert.rejects(f.run, { code: 'UNEXPECTED_TASK_IDENTITY' });
    assert.equal(f.writes().length, writes);
    assert.equal(f.requestRow.fields[f.requests.fields.routingStatus], 'queued');
});

test('retains a durable lock after an uncertain write and blocks blind retries', async (t) => {
    const f = await fixture(t);
    f.controls.loseResponse = f.it.tableId;
    await assert.rejects(f.run, { code: 'ROUTING_WRITE_REQUIRES_RECONCILIATION' });
    assert.equal(f.rows.get(f.it.tableId).length, 1);
    const journal = (await readFile(join(f.stateDirectory, 'routing.lock'), 'utf8')).trim();
    const events = (await readFile(join(f.stateDirectory, journal), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).event, 'intent');
    assert.equal(events.at(-1).fields[f.it.fields.status], 'queued');
    const writes = f.writes().length;
    await assert.rejects(f.run, { code: 'ROUTING_STATE_LOCKED' });
    assert.equal(f.writes().length, writes);
});
