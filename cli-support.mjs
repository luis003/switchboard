import { open } from 'node:fs/promises';

export const JSON_LIMIT = 1024 * 1024;
export const PUBLICATION_LIMIT = 4 * JSON_LIMIT;
export const REPORT_LIMIT = 4 * JSON_LIMIT;
export const SNAPSHOT_LIMIT = 5 * JSON_LIMIT;
const READER_ERRORS = new Set([
    'FORBIDDEN', 'HTTP_ERROR', 'INVALID_INPUT', 'INVALID_RESPONSE', 'NETWORK_ERROR', 'NOT_FOUND',
    'PAGE_LIMIT', 'RATE_LIMITED', 'RECORD_LIMIT', 'REDIRECT', 'REPEATED_OFFSET', 'RESPONSE_TOO_LARGE',
    'TIMEOUT', 'UNAUTHORIZED',
]);

export class JsonFileError extends Error {
    constructor(code) { super(code); this.code = code; }
}

export async function readJson(path, maxBytes = JSON_LIMIT) {
    try {
        const file = await open(path, 'r');
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > maxBytes) throw new Error();
            const buffer = Buffer.alloc(maxBytes + 1);
            let length = 0;
            while (length < buffer.length) {
                const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
                if (!bytesRead) break;
                length += bytesRead;
            }
            if (length > maxBytes) throw new Error();
            return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
        } finally { await file.close(); }
    } catch { throw new JsonFileError('INVALID_JSON_FILE'); }
}

export function encodeJson(value, maxBytes = JSON_LIMIT) {
    let serialized;
    try { serialized = JSON.stringify(value); }
    catch { throw new JsonFileError('INVALID_JSON_VALUE'); }
    if (serialized === undefined) throw new JsonFileError('INVALID_JSON_VALUE');
    const body = serialized + '\n';
    if (Buffer.byteLength(body) > maxBytes) throw new JsonFileError('JSON_OUTPUT_TOO_LARGE');
    return body;
}

export function readerErrorLines(error) {
    if (!READER_ERRORS.has(error?.code)) return null;
    const lines = [error.code];
    if (error.code === 'RATE_LIMITED') {
        const delay = error.retryAfterSeconds;
        lines.push(`RETRY_AFTER_SECONDS=${Number.isSafeInteger(delay) && delay >= 30 ? delay : 30}`);
    }
    return lines;
}
