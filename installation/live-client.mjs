import { setTimeout as sleep } from 'node:timers/promises';
import { createAirtableReader } from '../airtable/client.mjs';

const ORIGIN = 'https://api.airtable.com';
const LIMIT = 5 * 1024 * 1024;
const ID = { base: /^app[A-Za-z0-9]{14}$/, table: /^tbl[A-Za-z0-9]{14}$/, workspace: /^wsp[A-Za-z0-9]{14}$/ };

export class InstallationTransportError extends Error {
    constructor(code) { super(code); this.name = 'InstallationTransportError'; this.code = code; }
}
const fail = (code) => { throw new InstallationTransportError(code); };
function id(value, kind) { if (typeof value !== 'string' || !ID[kind].test(value)) fail('INVALID_TARGET'); return value; }

// Explicitly additive only. No generic URL, PATCH, DELETE, token persistence or retry API.
export function createInstallationClient({ token, fetchImpl = globalThis.fetch, sleepImpl = sleep, timeoutMs = 20000 } = {}) {
    if (typeof token !== 'string' || !token || /[\x00-\x20\x7f]/.test(token)) fail('INVALID_CREDENTIAL');
    if (typeof fetchImpl !== 'function' || typeof sleepImpl !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) fail('INVALID_TRANSPORT');
    let tail = Promise.resolve();
    async function post(path, body) {
        const serialized = JSON.stringify(body);
        if (!serialized || Buffer.byteLength(serialized) > 1024 * 1024) fail('INVALID_BODY');
        const operation = tail.then(async () => {
            await sleepImpl(250);
            const controller = new AbortController();
            const deadline = performance.now() + timeoutMs;
            let timer;
            let reader;
            let response;
            try {
                const timeout = new Promise((_, reject) => {
                    timer = setTimeout(() => { controller.abort(); reject(new InstallationTransportError('WRITE_REQUIRES_RECONCILIATION')); }, timeoutMs);
                });
                const work = (async () => {
                response = await fetchImpl(`${ORIGIN}${path}`, {
                    method: 'POST', redirect: 'error', signal: controller.signal,
                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: serialized,
                });
                // Once dispatched, every unsuccessful outcome requires reconciliation before retry.
                if (controller.signal.aborted || performance.now() >= deadline || response.redirected || !response.ok) fail('WRITE_REQUIRES_RECONCILIATION');
                reader = response.body?.getReader();
                if (!reader) fail('WRITE_REQUIRES_RECONCILIATION');
                const chunks = [];
                let length = 0;
                while (true) {
                    const result = await reader.read();
                    if (controller.signal.aborted || performance.now() >= deadline) fail('WRITE_REQUIRES_RECONCILIATION');
                    if (result.done) break;
                    length += result.value.byteLength;
                    if (length > LIMIT) fail('WRITE_REQUIRES_RECONCILIATION');
                    chunks.push(result.value);
                }
                return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
                })();
                return await Promise.race([work, timeout]);
            } catch {
                fail('WRITE_REQUIRES_RECONCILIATION');
            } finally {
                clearTimeout(timer);
                const stream = reader ?? response?.body;
                if (stream) { try { void stream.cancel().catch(() => {}); } catch { /* preserve write outcome */ } }
            }
        });
        tail = operation.catch(() => {});
        return operation;
    }
    return Object.freeze({
        async getSchema(baseId) {
            const reader = createAirtableReader({ token, baseId: id(baseId, 'base'), fetchImpl, sleepImpl, timeoutMs });
            return reader.getSchema();
        },
        createBase(workspaceId, name, tables) { return post('/v0/meta/bases', { workspaceId: id(workspaceId, 'workspace'), name, tables }); },
        createTable(baseId, definition) { return post(`/v0/meta/bases/${id(baseId, 'base')}/tables`, definition); },
        createField(baseId, tableId, definition) { return post(`/v0/meta/bases/${id(baseId, 'base')}/tables/${id(tableId, 'table')}/fields`, definition); },
    });
}
