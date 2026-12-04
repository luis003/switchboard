import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEquipmentFixture, equipmentPackUrl } from '../airtable/fixtures.mjs';

const cliPath = fileURLToPath(new URL('../airtable/cli.mjs', import.meta.url));
const packPath = fileURLToPath(equipmentPackUrl);
const fakeToken = 'synthetic-never-printed-token';
const responseStub = `
    globalThis.fetch = async (url, options) => {
        const { hostname, pathname } = new URL(url);
        if (options.method !== 'GET' || hostname !== 'api.airtable.com' ||
            !pathname.endsWith('/tables') || !process.env.INTAKEAXIS_TEST_RESPONSE) {
            throw Error('synthetic upstream detail');
        }
        return Response.json(JSON.parse(process.env.INTAKEAXIS_TEST_RESPONSE),
            JSON.parse(process.env.INTAKEAXIS_TEST_RESPONSE_INIT));
    };
`;
const importStub = `data:text/javascript,${encodeURIComponent(responseStub)}`;

function cli(args, { token = '', response = '', responseInit = {} } = {}) {
    const { error, status, stdout, stderr } = spawnSync(process.execPath, ['--import', importStub, cliPath, ...args], {
        encoding: 'utf8', timeout: 5000,
        env: {
            ...process.env,
            INTAKEAXIS_AIRTABLE_TOKEN: token,
            INTAKEAXIS_TEST_RESPONSE: response,
            INTAKEAXIS_TEST_RESPONSE_INIT: JSON.stringify(responseInit),
        },
    });
    if (error) throw error;
    return { status, stdout, stderr };
}

test('demo and contract commands emit JSON without a live token', () => {
    const demo = cli(['demo']);
    assert.equal(demo.status, 0, demo.stderr);
    assert.equal(demo.stderr, '');
    assert.equal(JSON.parse(demo.stdout).mode, 'synthetic-demo');

    const contract = cli(['contract', '--pack', packPath]);
    assert.equal(contract.status, 0, contract.stderr);
    assert.equal(contract.stderr, '');
    const { tables } = JSON.parse(contract.stdout);
    assert.equal(tables.requests.fields['input.isolated'].type, 'checkbox');
    assert.equal(tables.tasks.fields.title.owner, 'customer');
});

test('live commands require explicit mode and token, and reject unknown, duplicate, and write flags', () => {
    const preflight = ['preflight', '--pack', packPath, '--base', 'appA0000000000001'];
    const preview = ['preview', '--pack', packPath, '--binding', 'unused.json', '--record', 'recA0000000000001'];
    for (const args of [preflight, preview, ['demo', '--apply'], [...preflight, '--live', '--live'],
        [...preflight, '--live', '--token', fakeToken], [...preflight, '--live', '--host', 'https://example.invalid']]) {
        const result = cli(args);
        assert.deepEqual(result, { status: 1, stdout: '', stderr: 'USAGE\n' });
    }
    assert.deepEqual(cli([...preflight, '--live']), { status: 1, stdout: '', stderr: 'TOKEN_REQUIRED\n' });
});

test('preflight reports schema incompatibility separately from redacted API failures', async () => {
    const pack = JSON.parse(await readFile(packPath, 'utf8'));
    const fixture = createEquipmentFixture(pack);
    const args = ['preflight', '--live', '--pack', packPath, '--base', fixture.binding.baseId];
    const good = cli(args, { token: fakeToken, response: JSON.stringify(fixture.schema) });
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(JSON.parse(good.stdout).binding, fixture.binding);

    const incompatible = cli(args, { token: fakeToken, response: '{"tables":[]}' });
    assert.equal(incompatible.status, 1);
    assert.equal(incompatible.stderr, '');
    assert.equal(JSON.parse(incompatible.stdout).ok, false);
    assert.equal(JSON.parse(incompatible.stdout).binding, null);

    const upstreamError = cli(args, { token: fakeToken });
    assert.deepEqual(upstreamError, { status: 1, stdout: '', stderr: 'NETWORK_ERROR\n' });
});

test('live preflight exposes only known HTTP errors and a safe rate limit delay', () => {
    const args = ['preflight', '--live', '--pack', packPath, '--base', 'appA0000000000001'];
    const response = JSON.stringify({ error: { message: `synthetic upstream body: ${fakeToken}` } });
    for (const [status, retryAfter, stderr] of [
        [401, '', 'UNAUTHORIZED\n'],
        [403, '', 'FORBIDDEN\n'],
        [429, '12', 'RATE_LIMITED\nRETRY_AFTER_SECONDS=30\n'],
        [429, '120', 'RATE_LIMITED\nRETRY_AFTER_SECONDS=120\n'],
        [429, '999999999999999999999', `RATE_LIMITED\nRETRY_AFTER_SECONDS=${Number.MAX_SAFE_INTEGER}\n`],
    ]) {
        const result = cli(args, {
            token: fakeToken, response, responseInit: { status, headers: { 'retry-after': retryAfter } },
        });
        assert.deepEqual(result, { status: 1, stdout: '', stderr });
    }
});

test('bounded JSON files and an invalid binding fail with no echoed data', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'intakeaxis-cli-'));
    try {
        const file = join(temp, 'input.json');
        await writeFile(file, ' '.repeat(1024 * 1024 + 1));
        const tooLarge = cli(['contract', '--pack', file]);
        assert.deepEqual(tooLarge, { status: 1, stdout: '', stderr: 'INVALID_JSON_FILE\n' });

        await writeFile(file, JSON.stringify({ version: 1, baseId: 'appA0000000000001', tenantId: fakeToken }));
        const badBinding = cli(['preview', '--live', '--pack', packPath, '--binding', file,
            '--record', 'recA0000000000001'], { token: fakeToken });
        assert.deepEqual(badBinding, { status: 1, stdout: '', stderr: 'INVALID_BINDING_SCOPE\n' });
    } finally {
        await rm(join(temp, 'input.json'), { force: true });
        await rmdir(temp);
    }
});
