import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAirtableReader } from '../airtable/client.mjs';

const token = 'synthetic-reader-token';
const baseId = 'appAAAAAAAAAAAAAA';
const tableId = 'tblBBBBBBBBBBBBBB';
const fieldId = 'fldCCCCCCCCCCCCCC';
const extraFieldId = 'fldDDDDDDDDDDDDDD';
const recordId = 'recEEEEEEEEEEEEEE';
const nextRecordId = 'recFFFFFFFFFFFFFF';
const hidden = 'private synthetic input';
const filterByFormula = "RECORD_ID() = 'recEEEEEEEEEEEEEE'";
const query = { tableId, fieldIds: [fieldId], filterByFormula };
const firstRecord = { id: recordId, fields: { [fieldId]: 'Synthetic detail' } };
const nextRecord = { id: nextRecordId, fields: {} };

function reader(fetchImpl, overrides = {}) {
    let now = 0;
    return createAirtableReader({
        token, baseId, fetchImpl,
        nowImpl: () => now,
        sleepImpl: async (ms) => { now += ms; },
        ...overrides,
    });
}

function json(value, init) {
    return Response.json(value, init);
}

function redacted(code) {
    return (failure) => {
        assert.equal(failure.code, code);
        assert.equal(failure.cause, undefined);
        for (const value of [token, hidden, filterByFormula]) {
            assert.equal(String(failure).includes(value), false);
            assert.equal(JSON.stringify(failure).includes(value), false);
        }
        return true;
    };
}

test('uses scoped GETs with bearer auth, a fixed HTTPS origin and explicit field projection', async () => {
    const calls = [];
    const client = reader(async (url, options) => {
        calls.push({ url: new URL(url), options });
        return calls.length === 1
            ? json({ tables: [{ id: tableId, fields: [] }], requestId: hidden })
            : json({ records: [{ ...firstRecord, unrequestedMetadata: hidden }] });
    }, { token: '  ' + token + '  ' });
    const fieldIds = [fieldId, extraFieldId];
    assert.deepEqual(await client.getSchema(), { tables: [{ id: tableId, fields: [] }] });
    assert.deepEqual(await client.listRecords({ ...query, fieldIds }), [firstRecord]);
    assert.equal(calls.length, 2);
    for (const { url, options } of calls) {
        assert.equal(url.origin, 'https://api.airtable.com');
        assert.equal(url.href.includes(token), false);
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.Authorization, 'Bearer ' + token);
        assert.equal(options.body, undefined);
        assert.ok(options.signal instanceof AbortSignal);
    }
    assert.equal(calls[0].url.pathname, '/v0/meta/bases/' + baseId + '/tables');
    assert.equal(calls[0].url.search, '');
    const { url } = calls[1];
    assert.equal(url.pathname, '/v0/' + baseId + '/' + tableId);
    assert.deepEqual([...url.searchParams], [
        ['fields[]', fieldId],
        ['fields[]', extraFieldId],
        ['filterByFormula', filterByFormula],
        ['returnFieldsByFieldId', 'true'],
        ['pageSize', '100'],
    ]);
});

test('collects pages using the opaque offset and retains the field scope and filter', async () => {
    const seen = [];
    const offset = 'sample/offset +?&';
    const client = reader(async (url) => {
        seen.push(new URL(url));
        return seen.length === 1
            ? json({ records: [firstRecord], offset, extra: hidden })
            : json({ records: [nextRecord] });
    });
    assert.deepEqual(await client.listRecords({ ...query, maxRecords: 2 }), [firstRecord, nextRecord]);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].searchParams.has('offset'), false);
    assert.equal(seen[1].searchParams.get('offset'), offset);
    seen[1].searchParams.delete('offset');
    assert.equal(seen[1].href, seen[0].href);
});

test('allows bounded full-table configuration reads without a formula across pages', async () => {
    let calls = 0;
    const client = reader(async (url) => {
        const parsed = new URL(url);
        assert.equal(parsed.searchParams.has('filterByFormula'), false);
        assert.deepEqual(parsed.searchParams.getAll('fields[]'), [fieldId]);
        calls++;
        return calls === 1 ? json({ records: [firstRecord], offset: 'next' }) : json({ records: [nextRecord] });
    });
    assert.deepEqual(await client.listRecords({ tableId, fieldIds: [fieldId], maxRecords: 2 }), [firstRecord, nextRecord]);
    assert.equal(calls, 2);
    await assert.rejects(client.listRecords({ ...query, filterByFormula: null }), redacted('INVALID_INPUT'));
});

test('retains an authenticated view ID across pages and rejects non-view identifiers', async () => {
    const seen = [];
    const viewId = 'viwVVVVVVVVVVVVVV';
    const client = reader(async (url, options) => {
        seen.push(new URL(url));
        assert.equal(options.headers.Authorization, 'Bearer ' + token);
        return json(seen.length === 1 ? { records: [firstRecord], offset: 'next' } : { records: [nextRecord] });
    });
    assert.deepEqual(await client.listRecords({ ...query, viewId }), [firstRecord, nextRecord]);
    assert.deepEqual(seen.map((url) => url.searchParams.get('view')), [viewId, viewId]);
    for (const invalid of [null, 'Grid view', 'https://airtable.com/' + viewId, viewId + '\n']) {
        await assert.rejects(client.listRecords({ ...query, viewId: invalid }), redacted('INVALID_INPUT'));
    }
    assert.equal(seen.length, 2);
});

test('rejects a repeated offset instead of issuing another request', async () => {
    let calls = 0;
    const client = reader(async () => {
        calls++;
        return json({ records: [], offset: 'same' });
    });
    await assert.rejects(client.listRecords(query), redacted('REPEATED_OFFSET'));
    assert.equal(calls, 2);
});

test('bounds pages even when an upstream sends empty pages with fresh offsets', async () => {
    let calls = 0;
    const client = reader(async () => json({ records: [], offset: String(++calls) }));
    await assert.rejects(client.listRecords(query), redacted('PAGE_LIMIT'));
    assert.equal(calls, 100);
});

test('rejects over-limit results and never truncates at a continued page boundary', async () => {
    const client = reader(async () => json({ records: [firstRecord, nextRecord] }));
    await assert.rejects(client.listRecords({ ...query, maxRecords: 1 }), redacted('RECORD_LIMIT'));
    let calls = 0;
    const continued = reader(async () => {
        calls++;
        return json({ records: [firstRecord], offset: 'more' });
    });
    await assert.rejects(continued.listRecords({ ...query, maxRecords: 1 }), redacted('RECORD_LIMIT'));
    assert.equal(calls, 1);
});

test('rejects malformed schema and record responses without echoing values', async () => {
    for (const data of [
        null,
        { records: {} },
        { records: [null] },
        { records: [{ id: 'recbad-' + token, fields: {} }] },
        { records: [{ id: recordId + '\n', fields: {} }] },
        { records: [{ id: recordId, fields: [] }] },
        { records: [{ id: recordId, fields: { [hidden]: token } }] },
        { records: [], offset: '' },
        { records: [], offset: null },
    ]) {
        await assert.rejects(reader(async () => json(data)).listRecords(query), redacted('INVALID_RESPONSE'));
    }
    const badSchema = reader(async () => json({ tables: hidden }));
    await assert.rejects(badSchema.getSchema(), redacted('INVALID_RESPONSE'));
    const badJson = reader(async () => new Response('bad JSON ' + token + hidden));
    await assert.rejects(badJson.listRecords(query), redacted('INVALID_RESPONSE'));
    const badUtf8 = reader(async () => new Response(Uint8Array.of(0xc3, 0x28)));
    await assert.rejects(badUtf8.getSchema(), redacted('INVALID_RESPONSE'));
});

test('rejects duplicate record IDs within and across pages', async () => {
    const samePage = reader(async () => json({ records: [firstRecord, firstRecord] }));
    await assert.rejects(samePage.listRecords(query), redacted('INVALID_RESPONSE'));
    let calls = 0;
    const acrossPages = reader(async () => json(++calls === 1
        ? { records: [firstRecord], offset: 'more' }
        : { records: [firstRecord] }));
    await assert.rejects(acrossPages.listRecords(query), redacted('INVALID_RESPONSE'));
    assert.equal(calls, 2);
});

test('validates base and table scope, projection and bounded query options before fetch', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; };
    assert.throws(() => reader(fetchImpl, { baseId: baseId + '/../' + hidden }), redacted('INVALID_INPUT'));
    assert.throws(() => reader(fetchImpl, { token: '\n  ' }), redacted('INVALID_INPUT'));
    assert.throws(() => reader(fetchImpl, { timeoutMs: 0 }), redacted('INVALID_INPUT'));
    const client = reader(fetchImpl);
    for (const overrides of [
        { tableId: tableId + '?access=' + token },
        { tableId: tableId + '\n' },
        { fieldIds: [] },
        { fieldIds: [fieldId, fieldId] },
        { fieldIds: [fieldId + '\n'] },
        { fieldIds: Array(1) },
        { fieldIds: Array.from({ length: 103 }, (_, index) => index).map((index) => 'fld' + String(index).padStart(14, '0')) },
        { filterByFormula: ' ' },
        { filterByFormula: 'x'.repeat(4097) },
        { maxRecords: 0 },
        { maxRecords: 1.5 },
    ]) {
        await assert.rejects(client.listRecords({ ...query, ...overrides }), redacted('INVALID_INPUT'));
    }
    assert.equal(calls, 0);
});

test('returns a redacted Retry-After of at least 30 seconds without retrying', async () => {
    for (const [header, expected] of [[undefined, 30], ['2', 30], ['45', 45], [hidden, 30]]) {
        let calls = 0;
        const client = reader(async () => {
            calls++;
            const headers = header === undefined ? {} : { 'Retry-After': header };
            return new Response(hidden + token + filterByFormula, { status: 429, headers });
        });
        await assert.rejects(client.listRecords(query), (failure) => {
            assert.equal(failure.retryAfterSeconds, expected);
            return redacted('RATE_LIMITED')(failure);
        });
        assert.equal(calls, 1);
    }
});

test('refuses redirects and keeps status and transport exceptions redacted', async () => {
    for (const [status, code] of [
        [302, 'REDIRECT'],
        [401, 'UNAUTHORIZED'],
        [403, 'FORBIDDEN'],
        [404, 'NOT_FOUND'],
        [500, 'HTTP_ERROR'],
    ]) {
        const client = reader(async (url, options) => {
            assert.equal(options.redirect, 'error');
            return new Response(token + hidden + filterByFormula, {
                status,
                headers: { Location: 'https://untrusted.example/' + token },
            });
        });
        await assert.rejects(client.listRecords(query), redacted(code));
    }
    const client = reader(async () => { throw new Error(hidden + token + filterByFormula); });
    await assert.rejects(client.listRecords(query), redacted('NETWORK_ERROR'));
});

test('rejects response streams that exceed the bytes limit', async () => {
    let cancelled = false;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(5 * 1024 * 1024));
            controller.enqueue(Uint8Array.of(0x61));
        },
        cancel() {
            cancelled = true;
        },
    });
    const client = reader(async () => new Response(body));
    await assert.rejects(client.getSchema(), redacted('RESPONSE_TOO_LARGE'));
    assert.equal(cancelled, true);
});

test('aborts both a stalled fetch and a stalled body, including uncooperative transports', async () => {
    let fetchSignal;
    const stalledFetch = reader(async (_url, options) => {
        fetchSignal = options.signal;
        return new Promise(() => {});
    }, { timeoutMs: 20 });
    await assert.rejects(stalledFetch.getSchema(), redacted('TIMEOUT'));
    assert.equal(fetchSignal.aborted, true);

    let bodySignal;
    let bodyCancelled = false;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode('{"tables":'));
        },
        cancel() {
            bodyCancelled = true;
        },
    });
    const stalledBody = reader(async (_url, options) => {
        bodySignal = options.signal;
        return new Response(body);
    }, { timeoutMs: 20 });
    await assert.rejects(stalledBody.getSchema(), redacted('TIMEOUT'));
    assert.equal(bodySignal.aborted, true);
    assert.equal(bodyCancelled, true);
});

test('exposes immutable base identity and spaces request starts within a reader', async () => {
    const startTimes = [];
    let now = 100;
    const client = reader(async () => {
        startTimes.push(now);
        return json({ tables: [] });
    }, {
        nowImpl: () => now,
        sleepImpl: async (ms) => { now += ms; },
    });
    assert.equal(client.baseId, baseId);
    assert.throws(() => { client.baseId = 'appZZZZZZZZZZZZZZ'; }, TypeError);
    await Promise.all([client.getSchema(), client.getSchema(), client.getSchema()]);
    assert.deepEqual(startTimes, [100, 325, 550]);
});

test('allows the two system fields plus all 100 pack fields in one projection', async () => {
    const fieldIds = Array.from({ length: 102 }, (_, index) => 'fld' + String(index).padStart(14, '0'));
    const client = reader(async (url) => {
        assert.deepEqual(url.searchParams.getAll('fields[]'), fieldIds);
        return json({ records: [] });
    });
    assert.deepEqual(await client.listRecords({ ...query, fieldIds }), []);
});

test('checks the elapsed body deadline even while ready chunks keep the timer from running', async () => {
    let now = 0;
    let pulls = 0;
    let streamCancelled = false;
    let fetchSignal;
    const client = reader(async (_url, { signal }) => {
        fetchSignal = signal;
        const body = new ReadableStream({
            pull(controller) {
                now += 1;
                pulls++;
                if (pulls === 50) {
                    controller.enqueue(new TextEncoder().encode('{"tables":[]}'));
                    controller.close();
                } else {
                    controller.enqueue(Uint8Array.of(0x20));
                }
            },
            cancel() {
                streamCancelled = true;
            },
        });
        return new Response(body);
    }, { nowImpl: () => now, timeoutMs: 5 });

    await assert.rejects(client.getSchema(), redacted('TIMEOUT'));
    assert.ok(pulls < 50);
    assert.equal(fetchSignal.aborted, true);
    assert.equal(streamCancelled, true);
});

test('rejects oversized encoded URLs before starting the initial or continued fetch', async () => {
    let calls = 0;
    const client = reader(async () => {
        calls++;
        return json({ records: [], offset: '\u3042'.repeat(2000) + hidden });
    });
    const filterByFormula = '\u3042'.repeat(2000) + hidden;
    await assert.rejects(client.listRecords({ ...query, filterByFormula }), redacted('INVALID_INPUT'));
    assert.equal(calls, 0);

    await assert.rejects(client.listRecords(query), redacted('INVALID_INPUT'));
    assert.equal(calls, 1);
});
