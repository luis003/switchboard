import { setTimeout as sleep } from 'node:timers/promises';

const AIRTABLE_ORIGIN = 'https://api.airtable.com';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const MAX_PROJECTED_FIELDS = 102;
const MIN_REQUEST_INTERVAL_MS = 225;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_FORMULA_LENGTH = 4096;
const MAX_URL_LENGTH = 16000;
const MAX_OFFSET_LENGTH = 4096;
const BASE_ID = /^app[a-zA-Z0-9]{14}$/;
const TABLE_ID = /^tbl[a-zA-Z0-9]{14}$/;
const VIEW_ID = /^viw[a-zA-Z0-9]{14}$/;
const FIELD_ID = /^fld[a-zA-Z0-9]{14}$/;
const RECORD_ID = /^rec[a-zA-Z0-9]{14}$/;

class AirtableReaderError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'AirtableReaderError';
        this.code = code;
    }
}

function error(code, message) {
    return new AirtableReaderError(code, message);
}

function invalidResponse() {
    return error('INVALID_RESPONSE', 'Airtable returned an invalid response.');
}

function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value, pattern) {
    return typeof value === 'string' && value.length === 17 && pattern.test(value);
}

function cancelStream(stream) {
    // A transport can fail during cancellation. Preserve the original failure.
    try {
        void stream?.cancel().catch(() => {});
    } catch {
        // Cancellation is best effort even for an invalid transport response.
    }
}

async function readJson(body, signal, checkDeadline) {
    if (!body) throw invalidResponse();
    const reader = body.getReader();
    const abortRead = () => cancelStream(reader);
    signal.addEventListener('abort', abortRead, { once: true });
    let bytes = new Uint8Array(0);
    let length = 0;
    let complete = false;
    try {
        while (true) {
            const { done, value } = await reader.read();
            checkDeadline();
            if (done) break;
            if (!(value instanceof Uint8Array)) throw invalidResponse();
            const requiredLength = length + value.byteLength;
            if (requiredLength > MAX_RESPONSE_BYTES) {
                throw error('RESPONSE_TOO_LARGE', 'Airtable response exceeded the byte limit.');
            }
            if (requiredLength > bytes.length) {
                const capacity = Math.min(MAX_RESPONSE_BYTES, Math.max(requiredLength, bytes.length * 2));
                const expanded = new Uint8Array(capacity);
                expanded.set(bytes);
                bytes = expanded;
            }
            bytes.set(value, length);
            length = requiredLength;
        }
        complete = true;
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
        checkDeadline();
        return data;
    } catch (cause) {
        checkDeadline();
        if (cause instanceof AirtableReaderError) throw cause;
        throw invalidResponse();
    } finally {
        signal.removeEventListener('abort', abortRead);
        if (!complete && !signal.aborted) cancelStream(reader);
        reader.releaseLock();
    }
}

function retryAfterSeconds(header) {
    if (typeof header !== 'string' || header.trim() === '') return 30;
    const value = header.trim();
    const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
    return Number.isFinite(seconds) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(30, seconds)) : 30;
}

function statusError(response) {
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
        return error('REDIRECT', 'Airtable redirects are refused.');
    }
    switch (response.status) {
        case 200:
            return null;
        case 429: {
            const failure = error('RATE_LIMITED', 'Airtable rate limited the request.');
            failure.retryAfterSeconds = retryAfterSeconds(response.headers?.get('retry-after'));
            return failure;
        }
        case 401:
            return error('UNAUTHORIZED', 'Airtable did not accept the credentials.');
        case 403:
            return error('FORBIDDEN', 'Airtable denied access to the requested resource.');
        case 404:
            return error('NOT_FOUND', 'Airtable did not find the requested resource.');
        default:
            return error('HTTP_ERROR', 'Airtable returned an unsuccessful status.');
    }
}

export function createAirtableReader(options = {}) {
    if (!isObject(options)) throw error('INVALID_INPUT', 'Reader options are required.');
    const {
        token, baseId, fetchImpl = globalThis.fetch, timeoutMs = 10000,
        sleepImpl = sleep, nowImpl = () => performance.now(),
    } = options;
    const credential = typeof token === 'string' ? token.trim() : '';
    if (!credential || /[\x00-\x20\x7f]/.test(credential)) {
        throw error('INVALID_INPUT', 'An Airtable bearer token is required.');
    }
    if (!isId(baseId, BASE_ID)) throw error('INVALID_INPUT', 'An Airtable base ID is required.');
    if ([fetchImpl, sleepImpl, nowImpl].some((fn) => typeof fn !== 'function')) {
        throw error('INVALID_INPUT', 'Reader dependencies must be functions.');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
        throw error('INVALID_INPUT', 'An integer timeout within the supported timer range is required.');
    }

    // Space request starts within this reader. Other readers and integrations
    // sharing the base still need coordinated rate limiting.
    let previousStart = Promise.resolve();
    let lastStart = -Infinity;

    function getJson(url) {
        if (url.href.length >= MAX_URL_LENGTH) {
            throw error('INVALID_INPUT', 'The encoded Airtable request URL exceeds the length limit.');
        }
        const start = previousStart.then(async () => {
            try {
                const waitMs = Math.ceil(MIN_REQUEST_INTERVAL_MS - (nowImpl() - lastStart));
                if (waitMs > 0) await sleepImpl(waitMs);
                lastStart = nowImpl();
            } catch {
                throw error('NETWORK_ERROR', 'The Airtable request could not be started.');
            }
            // Release the next start after dispatch, independently of this response.
            return { pending: requestJson(url) };
        });
        previousStart = start.then(() => {}, () => {});
        return start.then(({ pending }) => pending);
    }

    async function requestJson(url) {
        const controller = new AbortController();
        const { signal } = controller;
        const deadline = nowImpl() + timeoutMs;
        function expire() {
            if (!signal.aborted) controller.abort(error('TIMEOUT', 'Airtable request timed out.'));
            return signal.reason;
        }
        function checkDeadline() {
            if (signal.aborted || nowImpl() >= deadline) throw expire();
        }

        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(expire()), timeoutMs);
        });

        async function fetchJson() {
            let response;
            try {
                response = await fetchImpl(url, {
                    method: 'GET',
                    headers: { Authorization: 'Bearer ' + credential, Accept: 'application/json' },
                    redirect: 'error',
                    signal,
                });
            } catch {
                checkDeadline();
                throw error('NETWORK_ERROR', 'The Airtable request could not be completed.');
            }
            try {
                checkDeadline();
                if (!isObject(response) || !Number.isInteger(response.status) ||
                    response.status < 100 || response.status > 599) throw invalidResponse();
                const failure = statusError(response);
                if (failure) throw failure;
                return await readJson(response.body, signal, checkDeadline);
            } catch (cause) {
                cancelStream(response?.body);
                checkDeadline();
                if (cause instanceof AirtableReaderError) throw cause;
                throw invalidResponse();
            }
        }

        try {
            return await Promise.race([fetchJson(), timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    async function getSchema() {
        const data = await getJson(new URL('/v0/meta/bases/' + baseId + '/tables', AIRTABLE_ORIGIN));
        if (!isObject(data) || !Array.isArray(data.tables)) throw invalidResponse();
        return { tables: data.tables };
    }

    async function listRecords(options) {
        if (!isObject(options)) throw error('INVALID_INPUT', 'List options are required.');
        const { tableId, fieldIds, filterByFormula, viewId, maxRecords = 1000 } = options;
        if (!isId(tableId, TABLE_ID)) throw error('INVALID_INPUT', 'An Airtable table ID is required.');
        if (viewId !== undefined && !isId(viewId, VIEW_ID)) {
            throw error('INVALID_INPUT', 'An optional view must be an Airtable view ID.');
        }
        if (!Array.isArray(fieldIds) || fieldIds.length === 0 || fieldIds.length > MAX_PROJECTED_FIELDS) {
            throw error('INVALID_INPUT', 'Provide one to 102 distinct Airtable field IDs.');
        }
        const allowed = new Set();
        for (const id of fieldIds) {
            if (!isId(id, FIELD_ID) || allowed.has(id)) {
                throw error('INVALID_INPUT', 'Provide one to 102 distinct Airtable field IDs.');
            }
            allowed.add(id);
        }
        if (filterByFormula !== undefined && (typeof filterByFormula !== 'string' ||
            filterByFormula.length > MAX_FORMULA_LENGTH || filterByFormula.trim() === '')) {
            throw error('INVALID_INPUT', 'An optional formula must be nonblank and within the length limit.');
        }
        if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) {
            throw error('INVALID_INPUT', 'The record limit must be a positive integer.');
        }

        const url = new URL('/v0/' + baseId + '/' + tableId, AIRTABLE_ORIGIN);
        for (const id of allowed) url.searchParams.append('fields[]', id);
        if (viewId !== undefined) url.searchParams.set('view', viewId);
        if (filterByFormula !== undefined) url.searchParams.set('filterByFormula', filterByFormula);
        url.searchParams.set('returnFieldsByFieldId', 'true');
        url.searchParams.set('pageSize', String(PAGE_SIZE));
        const records = [];
        const recordIds = new Set();
        const offsets = new Set();
        for (let page = 0; page < MAX_PAGES; page++) {
            const data = await getJson(new URL(url));
            if (!isObject(data) || !Array.isArray(data.records) || data.records.length > PAGE_SIZE) {
                throw invalidResponse();
            }
            if (records.length + data.records.length > maxRecords) {
                throw error('RECORD_LIMIT', 'Airtable records exceeded the requested record limit.');
            }
            for (const record of data.records) {
                if (!isObject(record) || !isId(record.id, RECORD_ID) || !isObject(record.fields) ||
                    Object.keys(record.fields).some((id) => !allowed.has(id)) || recordIds.has(record.id)) {
                    throw invalidResponse();
                }
                records.push({ id: record.id, fields: record.fields });
                recordIds.add(record.id);
            }
            if (!Object.hasOwn(data, 'offset')) return records;
            const { offset } = data;
            if (typeof offset !== 'string' || offset.trim() === '' || offset.length > MAX_OFFSET_LENGTH) {
                throw invalidResponse();
            }
            if (offsets.has(offset)) throw error('REPEATED_OFFSET', 'Airtable repeated a pagination offset.');
            if (records.length === maxRecords) {
                throw error('RECORD_LIMIT', 'Airtable records exceeded the requested record limit.');
            }
            offsets.add(offset);
            url.searchParams.set('offset', offset);
        }
        throw error('PAGE_LIMIT', 'Airtable records exceeded the pagination limit.');
    }

    return Object.freeze({ baseId, getSchema, listRecords });
}
