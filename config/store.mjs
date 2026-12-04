import { open, mkdir, link, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { publishDraft, verifyPublication, canonicalStringify } from './compiler.mjs';
import { readJson, encodeJson, PUBLICATION_LIMIT } from '../cli-support.mjs';
export { readJson } from '../cli-support.mjs';

export class StoreError extends Error {
    constructor(code) { super(code); this.code = code; }
}

export async function loadPublication(path) {
    return verifyPublication(await readJson(path, PUBLICATION_LIMIT));
}

export function assertDraftArtifactSizes(draft, pack) {
    encodeJson(draft);
    encodeJson(pack);
}

// Install a completed file without replacing an existing revision. The local directory
// is operator-controlled storage, not an authenticated publication registry.
export async function publishToDirectory(draft, directory) {
    const publication = publishDraft(draft);
    // A successful publication must remain usable by both downstream CLIs.
    assertDraftArtifactSizes(draft, publication.pack);
    const revision = publication.pack.config.revision;
    const body = `${canonicalStringify(publication)}\n`;
    if (Buffer.byteLength(body) > PUBLICATION_LIMIT) throw new StoreError('PUBLICATION_TOO_LARGE');
    const root = resolve(directory);
    const path = join(root, `${revision}.json`);
    const temporary = join(root, `.publication-${randomUUID()}.tmp`);
    let created = false;
    try {
        await mkdir(root, { recursive: true });
        const file = await open(temporary, 'wx', 0o600);
        try { await file.writeFile(body, 'utf8'); await file.sync(); }
        finally { await file.close(); }
        try { await link(temporary, path); created = true; }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const existing = await loadPublication(path);
            if (canonicalStringify(existing) !== canonicalStringify(publication)) {
                throw new StoreError('PUBLICATION_CONFLICT');
            }
        }
        return { revision, path, created };
    } catch (error) {
        if (error instanceof StoreError) throw error;
        throw new StoreError('PUBLICATION_WRITE_FAILED');
    } finally { await unlink(temporary).catch(() => {}); }
}
