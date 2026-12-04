import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstallationClient } from '../installation/live-client.mjs';

const workspace = 'wsp00000000000001';
test('installer transport fixes host, refuses redirects and sends only explicit credentials', async () => {
    const calls = [];
    const client = createInstallationClient({ token: 'synthetic-token', sleepImpl: async () => {}, fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return new Response(JSON.stringify({ id: 'app00000000000001' }), { status: 200 });
    } });
    await client.createBase(workspace, 'Synthetic', [{ name: 'Requests', fields: [{ name: 'Title', type: 'singleLineText' }] }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.airtable.com/v0/meta/bases');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(JSON.parse(calls[0].options.body).workspaceId, workspace);
    await assert.rejects(async () => client.createTable('../other', {}), { code: 'INVALID_TARGET' });
    assert.equal(calls.length, 1);
});

test('uncertain writes, rejected HTTP and malformed success never automatically retry or echo bodies', async () => {
    for (const response of [() => { throw new Error('synthetic-secret'); }, () => new Response('synthetic-secret', { status: 429 }), () => new Response('not-json')]) {
        let calls = 0;
        const client = createInstallationClient({ token: 'synthetic-token', sleepImpl: async () => {}, fetchImpl: async () => { calls++; return response(); } });
        await assert.rejects(client.createBase(workspace, 'Synthetic', []), (error) => error.code === 'WRITE_REQUIRES_RECONCILIATION' && !error.message.includes('synthetic-secret'));
        assert.equal(calls, 1);
    }
});

test('oversized response stops an uncertain write and cancels its stream', async () => {
    const client = createInstallationClient({ token: 'synthetic-token', sleepImpl: async () => {}, fetchImpl: async () => new Response('x'.repeat(5 * 1024 * 1024 + 1)) });
    await assert.rejects(client.createBase(workspace, 'Synthetic', []), { code: 'WRITE_REQUIRES_RECONCILIATION' });
});

test('uncooperative fetch and response body are bounded by the write deadline', async () => {
    for (const fetchImpl of [async () => new Promise(() => {}), async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }))]) {
        const client = createInstallationClient({ token: 'synthetic-token', sleepImpl: async () => {}, timeoutMs: 10, fetchImpl });
        await assert.rejects(client.createBase(workspace, 'Synthetic', []), { code: 'WRITE_REQUIRES_RECONCILIATION' });
    }
});

test('rejected HTTP responses cancel their unread response bodies', async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const client = createInstallationClient({ token: 'synthetic-token', sleepImpl: async () => {}, fetchImpl: async () => new Response(body, { status: 429 }) });
    await assert.rejects(client.createBase(workspace, 'Synthetic', []), { code: 'WRITE_REQUIRES_RECONCILIATION' });
    assert.equal(cancelled, true);
});
