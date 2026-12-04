import { setTimeout as sleep } from 'node:timers/promises';
import { createAirtableReader } from '../airtable/client.mjs';
import { fail, isId } from './schema.mjs';

const origin = 'https://api.airtable.com';
const responseLimit = 5 * 1024 * 1024;
const requestLimit = 16 * 1024;
const minInterval = 250;

/** Fixed-host transport with projected reads and narrow single-record writes. */
export function createRoutingClient({
    token, fetchImpl = globalThis.fetch, sleepImpl = sleep, timeoutMs = 10000,
} = {}) {
    if (typeof token !== 'string' || !token || /[\x00-\x20\x7f]/.test(token) ||
        typeof fetchImpl !== 'function' || typeof sleepImpl !== 'function' ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) fail('INVALID_ROUTING_CLIENT');
    const readers = new Map();
    const previousStarts = new Map();
    const lastStarts = new Map();

    function transport(baseId) {
        return async (url, options) => {
            const start = (previousStarts.get(baseId) ?? Promise.resolve()).then(async () => {
                const delay = minInterval - (performance.now() - (lastStarts.get(baseId) ?? -Infinity));
                if (delay > 0) await sleepImpl(delay, undefined, { signal: options.signal });
                options.signal?.throwIfAborted();
                lastStarts.set(baseId, performance.now());
            });
            previousStarts.set(baseId, start.catch(() => {}));
            await start;
            return fetchImpl(url, options);
        };
    }

    function reader(baseId) {
        if (!readers.has(baseId)) {
            readers.set(baseId, createAirtableReader({ baseId, token, fetchImpl: transport(baseId), sleepImpl, timeoutMs }));
        }
        return readers.get(baseId);
    }

    async function write(baseId, tableId, fields, method, recordId) {
        if (!isId(baseId, 'base') || !isId(tableId, 'table') ||
            (method === 'PATCH' && !isId(recordId, 'record')) || !fields || typeof fields !== 'object' ||
            Object.keys(fields).length < 1 || Object.keys(fields).length > 5 ||
            Object.entries(fields).some(([key, value]) => !isId(key, 'field') || typeof value !== 'string')) {
            fail('INVALID_RECORD_WRITE');
        }
        const body = JSON.stringify({ records: [{ ...(recordId === undefined ? {} : { id: recordId }), fields }],
            returnFieldsByFieldId: true, typecast: false });
        if (Buffer.byteLength(body) > requestLimit) fail('INVALID_RECORD_WRITE');
        const controller = new AbortController();
        let timeout;
        let stream;
        let response;
        const deadline = performance.now() + timeoutMs;
        function checkDeadline() {
            controller.signal.throwIfAborted();
            if (performance.now() >= deadline) {
                controller.abort();
                fail('ROUTING_WRITE_TIMEOUT');
            }
        }
        const expired = new Promise((_, reject) => {
            timeout = setTimeout(() => {
                controller.abort();
                reject(new Error('ROUTING_WRITE_TIMEOUT'));
            }, timeoutMs);
        });
        const work = async () => {
            response = await transport(baseId)(new URL(`/v0/${baseId}/${tableId}`, origin), {
                method, body, redirect: 'error', signal: controller.signal,
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            });
            if (controller.signal.aborted) {
                void response.body?.cancel().catch(() => {});
            }
            checkDeadline();
            if (!response.ok || response.redirected || !response.body) fail('INVALID_RECORD_WRITE_RESPONSE');
            stream = response.body.getReader();
            const chunks = [];
            let length = 0;
            while (true) {
                const { done, value } = await stream.read();
                checkDeadline();
                if (done) break;
                if (!(value instanceof Uint8Array) || (length += value.byteLength) > responseLimit) {
                    fail('INVALID_RECORD_WRITE_RESPONSE');
                }
                chunks.push(value);
            }
            const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
            checkDeadline();
            const record = result?.records?.[0];
            if (!Array.isArray(result?.records) || result.records.length !== 1 || result.details || record?.details ||
                !isId(record?.id, 'record') || (recordId !== undefined && record.id !== recordId) ||
                !record.fields || Object.entries(fields).some(([key, value]) => record.fields[key] !== value)) {
                fail('INVALID_RECORD_WRITE_RESPONSE');
            }
            return { id: record.id };
        };
        try { return await Promise.race([work(), expired]); }
        catch { fail('ROUTING_WRITE_REQUIRES_RECONCILIATION'); }
        finally {
            clearTimeout(timeout);
            const bodyReader = stream ?? response?.body;
            if (bodyReader) {
                try { void bodyReader.cancel().catch(() => {}); }
                catch { /* Preserve the write outcome. */ }
            }
        }
    }

    return Object.freeze({
        getSchema: (baseId) => reader(baseId).getSchema(),
        listRecords: (baseId, options) => reader(baseId).listRecords(options),
        createRecord: (baseId, tableId, fields) => write(baseId, tableId, fields, 'POST'),
        updateRecord: (baseId, tableId, recordId, fields) => write(baseId, tableId, fields, 'PATCH', recordId),
    });
}
