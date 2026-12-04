import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runConfigurationCli } from '../config/cli.mjs';
import { exampleDraft } from '../config/demo.mjs';
import { validatePack, previewRequest } from '../airtable/preview.mjs';
import { createEquipmentFixture } from '../airtable/fixtures.mjs';
import { publishDraft, compileDraft } from '../config/compiler.mjs';
import { configurationContract } from '../config/airtable.mjs';
import { encodeJson, JSON_LIMIT, REPORT_LIMIT } from '../cli-support.mjs';
import { publishToDirectory } from '../config/store.mjs';

const cli = fileURLToPath(new URL('../config/cli.mjs', import.meta.url));
const offline = { env: {}, readerFactory: () => { throw Error('Unexpected network'); } };

function syntheticConfigurationReader(draft) {
    const id = (prefix, n) => prefix + String(n).padStart(14, '0');
    let fieldIndex = 1;
    let recordIndex = 1;
    const records = new Map();
    const tables = Object.entries(configurationContract().tables).map(([key, table], i) => {
        const fields = Object.values(table.fields).map((field) => ({ ...field, id: id('fld', fieldIndex++) }));
        const tableId = id('tbl', i + 1);
        records.set(tableId, draft.tables[key].map((row) => ({
            id: id('rec', recordIndex++), fields: Object.fromEntries(fields
                .filter(({ name }) => Object.hasOwn(row, name) && row[name] !== false)
                .map(({ id, name }) => [id, name === 'value' ? JSON.stringify(row[name]) : row[name]])),
        })));
        return { id: tableId, name: table.name, primaryFieldId: fields[0].id, fields };
    });
    return {
        baseId: id('app', 1),
        async getSchema() { return structuredClone({ tables }); },
        async listRecords({ tableId, filterByFormula, maxRecords }) {
            assert.equal(filterByFormula, undefined);
            assert.equal(maxRecords, 1000);
            assert.ok(records.has(tableId));
            return structuredClone(records.get(tableId));
        },
    };
}

async function tempDirectory(t) {
    const dir = await mkdtemp(join(tmpdir(), 'intakeaxis-config-cli-'));
    t.after(async () => {
        for (const name of await readdir(dir)) await unlink(join(dir, name));
        await rmdir(dir);
    });
    return dir;
}

function longDraft(valueLength) {
    const draft = exampleDraft();
    for (let lane = 0; lane < 4; lane++) {
        const key = `long-${lane}`;
        draft.tables.lanes.push({ key, workflowKey: 'onboarding', teamKey: 'it', enabled: true });
        draft.tables.templates.push({ key: 'long-task', laneKey: key });
        for (let condition = 0; condition < 100; condition++) {
            draft.tables.conditions.push({ key: `${key}-${condition}`, laneKey: key, fieldKey: 'employee',
                op: 'equals', value: 'x'.repeat(valueLength) });
        }
    }
    return draft;
}

test('table changes add a team without changing the engine or the old publication', async () => {
    const result = await runConfigurationCli(['demo'], offline);
    assert.equal(result.initial.tasks.length, 1);
    assert.equal(result.recheck.tasks.length, 1);
    assert.equal(result.recheck.tasks[0].teamKey, 'facilities');
    assert.deepEqual(result.originalAfterDraftEdit, result.initial);
    assert.notEqual(result.firstRevision, result.nextRevision);
    assert.deepEqual(new Set(result.updated.tasks.map(({ teamKey }) => teamKey)), new Set(['it', 'security']));
    assert.equal(result.otherWorkflow.tasks[0].templateKey, 'inspect-equipment');
});

test('published table changes reuse Airtable bindings and preserve existing managed tasks', async () => {
    const draft = exampleDraft();
    const first = publishDraft(draft);
    const fixture = createEquipmentFixture(first.pack);
    const { reader, binding, recordId } = fixture;
    const fields = binding.tables.requests.fields;
    fixture.request.fields = { [fields.typeKey]: 'onboarding', [fields['input.employee']]: 'Synthetic' };
    const initial = await previewRequest({ reader, binding, recordId, pack: first.pack });
    assert.equal(initial.creates.length, 1);
    fixture.addProposedTasks(initial.creates);
    draft.tables.teams.push({ key: 'security' });
    draft.tables.lanes.push({ key: 'access', workflowKey: 'onboarding', teamKey: 'security', enabled: true });
    draft.tables.templates.push({ key: 'review-access', laneKey: 'access' });
    const second = publishDraft(draft);
    const updated = await previewRequest({ reader, binding, recordId, pack: second.pack });
    assert.equal(updated.creates.length, 1);
    assert.equal(updated.plan.tasks[0].teamKey, 'security');
    assert.equal(updated.plan.configRevision, second.pack.config.revision);
    assert.equal((await previewRequest({ reader, binding, recordId, pack: first.pack })).creates.length, 0);
    assert.equal(fixture.taskRecords.length, 1);
});

test('validates, publishes, exports a compatible pack and previews only the selected revision', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'intakeaxis-config-cli-'));
    t.after(async () => {
        for (const name of await readdir(dir)) await unlink(join(dir, name));
        await rmdir(dir);
    });
    const draftPath = join(dir, 'draft.json');
    const requestPath = join(dir, 'request.json');
    await writeFile(draftPath, JSON.stringify(exampleDraft()));
    assert.equal((await runConfigurationCli(['validate', '--draft', draftPath], offline)).workflows, 2);
    const published = await runConfigurationCli(['publish', '--draft', draftPath, '--directory', dir], offline);
    const pack = await runConfigurationCli(['pack', '--publication', published.path], offline);
    validatePack(pack);
    await writeFile(requestPath, JSON.stringify({ tenantId: 'sample-org', installationId: 'operations',
        requestId: 'request-1', typeKey: 'onboarding', fields: { employee: 'Synthetic' } }));
    const result = await runConfigurationCli(['preview', '--publication', published.path, '--request', requestPath], offline);
    assert.equal(result.plan.configRevision, published.revision);
    assert.equal(result.plan.tasks.length, 1);
    const repair = { tenantId: 'sample-org', installationId: 'operations', requestId: 'repair-1',
        typeKey: 'equipment-repair', fields: { approved: 'true', location: 'Room 2' } };
    await writeFile(requestPath, JSON.stringify(repair));
    await assert.rejects(runConfigurationCli(['preview', '--publication', published.path, '--request', requestPath], offline),
        { code: 'INVALID_REQUEST' });
    delete repair.fields.approved;
    await writeFile(requestPath, JSON.stringify(repair));
    assert.equal((await runConfigurationCli(['preview', '--publication', published.path, '--request', requestPath], offline))
        .plan.tasks.length, 0);
    await writeFile(draftPath, '{broken draft');
    assert.deepEqual(await runConfigurationCli(['pack', '--publication', published.path], offline), pack);
});

test('rejects implicit live mode, credential flags and unexpected arguments', async () => {
    for (const args of [[], ['demo', '--apply'], ['demo', '--live'], ['example', '--token', 'secret'],
        ['bind', '--base', 'appAAAAAAAAAAAAAA', '--tenant', 'org', '--installation', 'main'],
        ['validate', '--draft', 'a', '--draft', 'b']]) {
        await assert.rejects(runConfigurationCli(args, offline), { code: 'USAGE' });
    }
    await assert.rejects(runConfigurationCli(['bind', '--live', '--base', 'appAAAAAAAAAAAAAA',
        '--tenant', 'org', '--installation', 'main'], offline), { code: 'TOKEN_REQUIRED' });
});

test('entry point outputs JSON and redacts failures', () => {
    const run = (args) => spawnSync(process.execPath, [cli, ...args], {
        encoding: 'utf8', timeout: 5000, env: { ...process.env, INTAKEAXIS_AIRTABLE_TOKEN: '' },
    });
    const example = run(['example']);
    assert.equal(example.status, 0, example.stderr);
    assert.deepEqual(JSON.parse(example.stdout), exampleDraft());
    const failure = run(['validate', '--draft', 'synthetic-private-filename-that-does-not-exist']);
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, '');
    assert.equal(failure.stderr, 'INVALID_JSON_FILE\n');
});

test('live-mode bind/capture hands off readable drafts and rejects oversized capture before output', async (t) => {
    const dir = await tempDirectory(t);
    for (const draft of [exampleDraft(), longDraft(4096)]) {
        const reader = syntheticConfigurationReader(draft);
        const options = { env: { INTAKEAXIS_AIRTABLE_TOKEN: 'synthetic' }, readerFactory: ({ baseId }) => {
            assert.equal(baseId, reader.baseId);
            return reader;
        } };
        const binding = await runConfigurationCli(['bind', '--live', '--base', reader.baseId,
            '--tenant', draft.tenantId, '--installation', draft.installationId], options);
        const bindingPath = join(dir, 'binding.json');
        await writeFile(bindingPath, encodeJson(binding));
        const args = ['capture', '--live', '--binding', bindingPath, '--name', draft.name];
        if (draft.tables.conditions.length > 100) {
            assert.doesNotThrow(() => publishDraft(draft)); // Structurally valid, byte budget is the boundary.
            await assert.rejects(runConfigurationCli(args, options), { code: 'JSON_OUTPUT_TOO_LARGE' });
            const before = await readdir(dir);
            await assert.rejects(publishToDirectory(draft, dir), { code: 'JSON_OUTPUT_TOO_LARGE' });
            assert.deepEqual(await readdir(dir), before);
            await writeFile(join(dir, 'oversized.json'), JSON.stringify(draft));
            await assert.rejects(runConfigurationCli(['publish', '--draft', join(dir, 'oversized.json'),
                '--directory', dir], offline), { code: 'INVALID_JSON_FILE' });
        } else {
            const captured = await runConfigurationCli(args, options);
            assert.deepEqual(captured, draft);
            const path = join(dir, 'captured.json');
            await writeFile(path, encodeJson(captured));
            assert.equal((await runConfigurationCli(['validate', '--draft', path], offline)).valid, true);
        }
    }
});

test('near-limit capture publication and pack export are accepted by the existing Airtable CLI', async (t) => {
    const dir = await tempDirectory(t);
    const draft = longDraft(2482);
    const source = encodeJson(draft);
    assert.ok(Buffer.byteLength(source) > 1000000 && Buffer.byteLength(source) <= JSON_LIMIT);
    const path = join(dir, 'draft.json');
    await writeFile(path, source);
    const publication = await runConfigurationCli(['publish', '--draft', path, '--directory', dir], offline);
    const exported = spawnSync(process.execPath, [cli, 'pack', '--publication', publication.path], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 2 * JSON_LIMIT,
    });
    assert.equal(exported.status, 0, exported.stderr);
    assert.ok(Buffer.byteLength(exported.stdout) <= JSON_LIMIT);
    const packPath = join(dir, 'pack.json');
    await writeFile(packPath, exported.stdout);
    const airtableCli = fileURLToPath(new URL('../airtable/cli.mjs', import.meta.url));
    const accepted = spawnSync(process.execPath, [airtableCli, 'contract', '--pack', packPath], {
        encoding: 'utf8', timeout: 5000,
    });
    assert.equal(accepted.status, 0, accepted.stderr);
});

test('validation failure prints safe row location without echoing cell content', async (t) => {
    const dir = await tempDirectory(t);
    const draft = exampleDraft();
    draft.tables.lanes[0].teamKey = 'private-missing-team';
    const path = join(dir, 'invalid.json');
    await writeFile(path, encodeJson(draft));
    const result = spawnSync(process.execPath, [cli, 'validate', '--draft', path], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'UNKNOWN_REFERENCE\nPATH=draft.tables.lanes[0].teamKey\n');
});

test('process preview reports all 250 tasks with long UTF8 keys even above the artifact limit', async (t) => {
    const dir = await tempDirectory(t);
    const key = (n) => '\u754c'.repeat(125) + String(n).padStart(3, '0');
    const draft = { version: 1, name: 'Large report', tenantId: key(1), installationId: key(2), tables: {
        workflows: [{ key: key(3), enabled: true }], teams: [{ key: key(4) }], inputs: [],
        lanes: [], conditions: [], requirements: [], templates: [],
    } };
    for (let lane = 0; lane < 25; lane++) {
        const laneKey = key(lane + 10);
        draft.tables.lanes.push({ key: laneKey, workflowKey: key(3), teamKey: key(4), enabled: true });
        for (let task = 0; task < 10; task++) draft.tables.templates.push({ key: key(task + 50), laneKey });
    }
    const publication = await publishToDirectory(draft, dir);
    const requestPath = join(dir, 'request.json');
    await writeFile(requestPath, encodeJson({ tenantId: key(1), installationId: key(2),
        requestId: key(5), typeKey: key(3), fields: {} }));
    const result = spawnSync(process.execPath, [cli, 'preview', '--publication', publication.path, '--request', requestPath], {
        encoding: 'utf8', timeout: 5000, maxBuffer: REPORT_LIMIT,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Buffer.byteLength(result.stdout) > JSON_LIMIT);
    assert.equal(JSON.parse(result.stdout).plan.tasks.length, 250);
    const existingPath = join(dir, 'existing.json');
    const existing = Array.from({ length: 1000 }, (_, n) => JSON.stringify([key(1), key(2), key(5), key(n), key(70)]));
    const snapshot = JSON.stringify(existing);
    assert.ok(Buffer.byteLength(snapshot) > JSON_LIMIT);
    await writeFile(existingPath, snapshot);
    const withHistory = spawnSync(process.execPath, [cli, 'preview', '--publication', publication.path,
        '--request', requestPath, '--existing', existingPath], { encoding: 'utf8', timeout: 5000, maxBuffer: REPORT_LIMIT });
    assert.equal(withHistory.status, 0, withHistory.stderr);
    assert.equal(JSON.parse(withHistory.stdout).plan.tasks.length, 250);
});

test('capture rejects a readable draft when compilation would exceed the pack budget', async (t) => {
    const dir = await tempDirectory(t);
    const draft = { version: 1, name: 'Pack expansion', tenantId: 'org', installationId: 'main', tables: {
        workflows: [], teams: [{ key: 't' }], inputs: [{ key: 'x', name: 'X', type: 'singleLineText' }],
        lanes: [], conditions: [], requirements: [], templates: [],
    } };
    for (let w = 0; w < 25; w++) {
        const workflowKey = w.toString(36);
        draft.tables.workflows.push({ key: workflowKey, enabled: true });
        for (let l = 0; l < 25; l++) {
            const key = (w * 25 + l).toString(36);
            draft.tables.lanes.push({ key, workflowKey, teamKey: 't', enabled: true });
            draft.tables.templates.push({ key: 't', laneKey: key });
        }
    }
    for (let n = 0; n < 100; n++) {
        const row = { key: n.toString(36), laneKey: '0', fieldKey: 'x', op: 'equals', value: '' };
        draft.tables.conditions.push(row);
        const room = JSON_LIMIT - Buffer.byteLength(JSON.stringify(draft) + '\n');
        const characters = Math.min(4096, Math.floor(room / 3));
        assert.ok(characters > 0);
        row.value = '\u754c'.repeat(characters);
        if (characters < 4096) break;
    }
    assert.ok(Buffer.byteLength(encodeJson(draft)) <= JSON_LIMIT);
    assert.ok(Buffer.byteLength(JSON.stringify(compileDraft(draft)) + '\n') > JSON_LIMIT);
    const reader = syntheticConfigurationReader(draft);
    const options = { env: { INTAKEAXIS_AIRTABLE_TOKEN: 'synthetic' }, readerFactory: () => reader };
    const binding = await runConfigurationCli(['bind', '--live', '--base', reader.baseId,
        '--tenant', draft.tenantId, '--installation', draft.installationId], options);
    const bindingPath = join(dir, 'binding.json');
    await writeFile(bindingPath, encodeJson(binding));
    await assert.rejects(runConfigurationCli(['capture', '--live', '--binding', bindingPath, '--name', draft.name], options),
        { code: 'JSON_OUTPUT_TOO_LARGE' });
});

test('process preview accepts compact history with every accepted key requiring JSON escaping', async (t) => {
    const dir = await tempDirectory(t);
    const key = (n) => '\ud800'.repeat(125) + String(n).padStart(3, '0');
    const draft = exampleDraft();
    draft.tenantId = key(1);
    draft.installationId = key(2);
    draft.tables.lanes[0].key = key(3);
    draft.tables.templates[0].laneKey = key(3);
    draft.tables.templates[0].key = key(4);
    draft.tables.requirements[0].laneKey = key(3);
    const publication = await publishToDirectory(draft, dir);
    const requestPath = join(dir, 'request.json');
    await writeFile(requestPath, JSON.stringify({ tenantId: key(1), installationId: key(2), requestId: key(5),
        typeKey: 'onboarding', fields: { employee: 'Synthetic' } }));
    const historyPath = join(dir, 'history.json');
    const history = Array.from({ length: 1000 }, (_, n) => JSON.stringify([key(1), key(2), key(5), key(n), key(4)]));
    const body = JSON.stringify(history);
    assert.ok(Buffer.byteLength(body) > 4 * JSON_LIMIT);
    await writeFile(historyPath, body);
    const result = spawnSync(process.execPath, [cli, 'preview', '--publication', publication.path,
        '--request', requestPath, '--existing', historyPath], { encoding: 'utf8', timeout: 5000, maxBuffer: REPORT_LIMIT });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).plan.tasks.length, 0);
});
