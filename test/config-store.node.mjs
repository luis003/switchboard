import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exampleDraft } from '../config/demo.mjs';
import { loadPublication, publishToDirectory, readJson } from '../config/store.mjs';

async function directory(t) {
    const dir = await mkdtemp(join(tmpdir(), 'intakeaxis-config-'));
    // Only known test-created files; no recursive deletion or junction traversal.
    t.after(async () => {
        for (const name of await readdir(dir)) await unlink(join(dir, name));
        await rmdir(dir);
    });
    return dir;
}

test('publishes once under concurrency and never replaces a revision', async (t) => {
    const dir = await directory(t);
    const draft = exampleDraft();
    const results = await Promise.all(Array.from({ length: 4 }, () => publishToDirectory(draft, dir)));
    assert.equal(results.filter(({ created }) => created).length, 1);
    assert.equal(new Set(results.map(({ path }) => path)).size, 1);
    const before = await readFile(results[0].path, 'utf8');
    const loaded = await loadPublication(results[0].path);
    assert.ok(Object.isFrozen(loaded.pack.config));
    draft.tables.teams.push({ key: 'new-team' });
    const next = await publishToDirectory(draft, dir);
    assert.notEqual(next.revision, results[0].revision);
    assert.equal(await readFile(results[0].path, 'utf8'), before);
    assert.equal((await readdir(dir)).length, 2);
});

test('rejects corrupt existing publications without overwriting them', async (t) => {
    const dir = await directory(t);
    const draft = exampleDraft();
    const result = await publishToDirectory(draft, dir);
    await writeFile(result.path, '{corrupt');
    await assert.rejects(publishToDirectory(draft, dir));
    assert.equal(await readFile(result.path, 'utf8'), '{corrupt');
    assert.deepEqual(await readdir(dir), [result.revision + '.json']);
});

test('bounds file input and rejects malformed UTF8, JSON and directories', async (t) => {
    const dir = await directory(t);
    const path = join(dir, 'input.json');
    for (const body of ['{invalid', Buffer.from([0xff]), ' '.repeat(65)]) {
        await writeFile(path, body);
        await assert.rejects(readJson(path, 64), { code: 'INVALID_JSON_FILE' });
    }
    await assert.rejects(readJson(dir), { code: 'INVALID_JSON_FILE' });
    await writeFile(path, '{"valid":true}');
    assert.deepEqual(await readJson(path, 64), { valid: true });
});
