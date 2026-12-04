import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoutingClient } from '../routing/client.mjs';

const token = 'synthetic-routing-token';
const baseId = 'appAAAAAAAAAAAAAA';
const tableId = 'tblBBBBBBBBBBBBBB';
const recordId = 'recCCCCCCCCCCCCCC';
const fieldId = 'fldDDDDDDDDDDDDDD';
const payload = 'Synthetic private value';
const fields = { [fieldId]: payload };
const privateResponse = 'Synthetic private response';

function uncertain(error) {
    assert.equal(error.code, 'ROUTING_WRITE_REQUIRES_RECONCILIATION');
    assert.equal(error.message, error.code);
    assert.equal(error.cause, undefined);
    for (const value of [token, payload, privateResponse]) {
        assert.equal(JSON.stringify(error).includes(value), false);
    }
    return true;
}

function client(fetchImpl, timeoutMs = 10000) {
    const calls = [];
    const instance = createRoutingClient({
        token, timeoutMs,
        async fetchImpl(url, options) {
            calls.push(options);
            assert.equal(url.href, `https://api.airtable.com/v0/${baseId}/${tableId}`);
            assert.equal(options.redirect, 'error');
            return fetchImpl(options);
        },
    });
    return {
        calls,
        create: () => instance.createRecord(baseId, tableId, fields),
        update: () => instance.updateRecord(baseId, tableId, recordId, fields),
    };
}

test('times out a stalled write, aborts the request and cancels a late response', async () => {
    const response = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const transport = client(() => response.promise, 50);
    await assert.rejects(transport.create(), uncertain);
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].signal.aborted, true);
    response.resolve(new Response(new ReadableStream({ cancel: cancelled.resolve })));
    await cancelled.promise;
    assert.equal(transport.calls.length, 1);
});

test('times out a stalled successful response body and cancels its pending reader', async () => {
    let cancelled = 0;
    const transport = client(() => new Response(new ReadableStream({
        cancel() { cancelled++; },
    })), 50);
    await assert.rejects(transport.update(), uncertain);
    assert.equal(cancelled, 1);
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].signal.aborted, true);
});

test('rejects redirect, throttled and unsuccessful write responses with immediate body cancellation', async (t) => {
    for (const status of [302, 429, 500]) {
        await t.test(String(status), async () => {
            let cancelled = 0;
            const response = new Response(new ReadableStream({
                start(controller) { controller.enqueue(new TextEncoder().encode(privateResponse)); },
                cancel() { cancelled++; },
            }), {
                status,
                headers: { Location: 'https://example.invalid/private', 'Retry-After': '30' },
            });
            const transport = client(() => response);
            await assert.rejects(transport.create(), uncertain);
            assert.equal(cancelled, 1);
            assert.equal(transport.calls.length, 1);
        });
    }
});

test('rejects an oversized write response while streaming and cancels the remaining body', async () => {
    let cancelled = 0;
    const transport = client(() => new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(5 * 1024 * 1024));
            controller.enqueue(new Uint8Array(1));
        },
        cancel() { cancelled++; },
    })));
    await assert.rejects(transport.create(), uncertain);
    assert.equal(cancelled, 1);
    assert.equal(transport.calls.length, 1);
});

test('rejects malformed write acknowledgements and never retries with mutated fields', async (t) => {
    const cases = {
        'invalid ID': { id: privateResponse, fields },
        'different ID': { id: 'recEEEEEEEEEEEEEE', fields },
        'missing fields': { id: recordId },
        'different field value': { id: recordId, fields: { [fieldId]: privateResponse } },
        'partial success': { id: recordId, fields, details: { message: 'partialSuccess' } },
    };
    for (const [description, record] of Object.entries(cases)) {
        await t.test(description, async () => {
            const transport = client(() => Response.json({ records: [record] }));
            await assert.rejects(transport.update(), uncertain);
            assert.equal(transport.calls.length, 1);
            assert.equal(transport.calls[0].method, 'PATCH');
            assert.deepEqual(JSON.parse(transport.calls[0].body).records, [{ id: recordId, fields }]);
        });
    }
});

test('redacts write transport exceptions and makes one attempt', async () => {
    const transport = client(() => { throw new Error([privateResponse, token, payload].join(' ')); });
    await assert.rejects(transport.create(), uncertain);
    assert.equal(transport.calls.length, 1);
});
