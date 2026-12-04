import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalStringify } from '../config/compiler.mjs';
import { readJson } from '../cli-support.mjs';
import { fail } from './schema.mjs';

async function pinDestinations(directory, binding) {
    const path = join(directory, 'binding.json');
    let previous;
    let exists = true;
    try {
        const handle = await open(path, 'r');
        await handle.close();
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        exists = false;
    }
    if (exists) previous = await readJson(path);
    const current = {
        central: binding.central,
        destinations: Object.fromEntries(binding.routes.map(({ sourceViewId, teamKey, ...target }) => [teamKey, target])),
    };
    if (exists) {
        if (canonicalStringify(previous.central) !== canonicalStringify(current.central) ||
            Object.entries(previous.destinations).some(([team, target]) =>
                !Object.hasOwn(current.destinations, team) ||
                canonicalStringify(current.destinations[team]) !== canonicalStringify(target))) {
            fail('ROUTING_BINDING_CHANGED');
        }
        if (canonicalStringify(current) === canonicalStringify(previous)) return;
    }
    const temporary = join(directory, randomUUID() + '.binding');
    const file = await open(temporary, 'wx', 0o600);
    try {
        await file.writeFile(JSON.stringify(current) + '\n');
        await file.sync();
    } finally {
        await file.close();
    }
    await rename(temporary, path);
}

export async function withRoutingState(directory, binding, run) {
    if (typeof directory !== 'string' || !directory.trim()) fail('ROUTING_STATE_REQUIRED');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const lockPath = join(directory, 'routing.lock');
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) {
        if (error.code === 'EEXIST') fail('ROUTING_STATE_LOCKED');
        throw error;
    }
    let journal;
    let uncertain = false;
    let step = 0;
    async function append(event) {
        await journal.writeFile(JSON.stringify(event) + '\n');
        await journal.sync();
    }
    try {
        const journalName = randomUUID() + '.jsonl';
        await lock.writeFile(journalName + '\n');
        await lock.sync();
        journal = await open(join(directory, journalName), 'wx', 0o600);
        return await run({
            pin: () => pinDestinations(directory, binding),
            async write(target, action, invoke) {
                await append({ event: 'intent', step: ++step, action, ...target });
                uncertain = true;
                try {
                    const record = await invoke();
                    await append({ event: 'confirmed', step, recordId: record.id });
                    uncertain = false;
                    return record;
                } catch {
                    fail('ROUTING_WRITE_REQUIRES_RECONCILIATION');
                }
            },
        });
    } finally {
        try { await journal?.close(); }
        finally {
            await lock.close();
            if (!uncertain) await unlink(lockPath);
        }
    }
}
