import { createHash } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { planInstallation, validateInstallationInput } from './planner.mjs';

export class InstallationApplyError extends Error {
    constructor(code) { super(code); this.name = 'InstallationApplyError'; this.code = code; }
}
const fail = (code) => { throw new InstallationApplyError(code); };
const pattern = { base: /^app[A-Za-z0-9]{14}$/, table: /^tbl[A-Za-z0-9]{14}$/, field: /^fld[A-Za-z0-9]{14}$/ };
const identity = (...parts) => JSON.stringify(parts);
function returnedId(value, kind) {
    if (typeof value !== 'string' || !pattern[kind].test(value)) fail('WRITE_REQUIRES_RECONCILIATION');
    return value;
}

// Only project schema metadata used by the planner; never capture record values.
export function projectSchema(baseId, schema) {
    if (!schema || !Array.isArray(schema.tables)) fail('INVALID_SCHEMA');
    return { version: 1, baseId, tables: schema.tables.map((table) => ({
        id: table.id, name: table.name, primaryFieldId: table.primaryFieldId,
        fields: table.fields.map((field) => {
            const result = { id: field.id, name: field.name, type: field.type };
            if (field.type === 'number') result.options = { precision: field.options?.precision };
            if (field.type === 'multipleRecordLinks') result.options = { linkedTableId: field.options?.linkedTableId };
            return result;
        }),
    })) };
}

export async function captureInstallation(input, client) {
    // Validate supplied intent before performing any network read.
    const placeholders = input?.topology?.bases?.filter((base) => base.kind === 'existing').map((base) => ({ version: 1, baseId: base.baseId, tables: [] }));
    input = validateInstallationInput({ ...input, snapshots: placeholders });
    const snapshots = [];
    for (const base of input.topology.bases) {
        if (base.kind === 'existing') snapshots.push(projectSchema(base.baseId, await client.getSchema(base.baseId)));
    }
    const captured = { ...input, snapshots };
    planInstallation(captured);
    return captured;
}

function fieldDefinition(field, tables) {
    const definition = { name: field.name, type: field.type };
    if (field.type === 'number') definition.options = field.options;
    if (field.type === 'multipleRecordLinks') {
        const target = tables.get(identity(field.options.target.pack, field.options.target.table));
        if (!target) fail('UNRESOLVED_LINK');
        definition.options = { linkedTableId: target.tableId };
    }
    return definition;
}

/** Additive schema installation only. Never activates workflows or executes tasks.
 * Journal files are local coordination evidence, not a multi-host installation registry.
 * A journal with any attempted write is never automatically replayed.
 */
export async function applyInstallation({ input, expectedFingerprint, stateDirectory, client }) {
    input = validateInstallationInput(input);
    const approved = planInstallation(input);
    if (approved.fingerprint !== expectedFingerprint) fail('PLAN_NOT_APPROVED');
    if (approved.blockers.length) fail('PLAN_BLOCKED');
    if (typeof stateDirectory !== 'string' || !stateDirectory.trim()) fail('STATE_DIRECTORY_REQUIRED');
    await mkdir(stateDirectory, { recursive: true });
    const journalKey = createHash('sha256').update(expectedFingerprint).digest('hex');
    let lock;
    try { lock = await open(join(stateDirectory, 'apply.lock'), 'wx'); }
    catch { fail('INSTALLATION_LOCKED'); }
    let journal;
    let attemptedWrite = false;
    let completed = false;
    try {
        try { journal = await open(join(stateDirectory, `${journalKey}.jsonl`), 'wx'); }
        catch { fail('JOURNAL_EXISTS_REVIEW_REQUIRED'); }
        const append = async (event) => { await journal.writeFile(JSON.stringify(event) + '\n'); await journal.sync(); };
        await append({ event: 'approved', fingerprint: expectedFingerprint });
        const current = await captureInstallation(input, client);
        const plan = planInstallation(current);
        if (plan.fingerprint !== expectedFingerprint || plan.blockers.length) fail('PLAN_STALE');
        const bases = new Map();
        const tables = new Map();
        const manifest = { version: 1, bases: [], packs: input.packs.map(({ key, revision }) => ({ key, revision })), tables: [] };
        let sequence = 0;
        async function write(operation, invoke) {
            const step = ++sequence;
            await append({ event: 'intent', step, operation });
            attemptedWrite = true;
            // A crash after this intent requires operator reconciliation; no blind retry.
            let result;
            try { result = await invoke(); }
            catch { await append({ event: 'uncertain', step }); fail('WRITE_REQUIRES_RECONCILIATION'); }
            return { step, result };
        }
        function bindTable(operation, response) {
            const tableId = returnedId(response.id, 'table');
            const primaryId = returnedId(response.primaryFieldId, 'field');
            const primary = response.fields?.find((field) => field.id === primaryId);
            if (!primary || primary.name !== operation.primaryField.contract.name || primary.type !== operation.primaryField.contract.type) fail('WRITE_REQUIRES_RECONCILIATION');
            if (manifest.tables.some((entry) => entry.tableId === tableId)) fail('WRITE_REQUIRES_RECONCILIATION');
            const entry = {
                pack: operation.pack, table: operation.table, base: operation.base, tableId,
                primaryField: operation.primaryField.field,
                fields: [{ field: operation.primaryField.field, fieldId: primaryId, contract: operation.primaryField.contract }],
            };
            tables.set(identity(entry.pack, entry.table), entry);
            manifest.tables.push(entry);
            return entry;
        }
        const bootstrapped = new Set();
        for (const operation of plan.operations) {
            if (operation.kind === 'useBase') bases.set(operation.base, operation.baseId);
            else if (operation.kind === 'createBase') {
                const first = plan.operations.find((op) => op.kind === 'createTable' && op.base === operation.base);
                if (!first) fail('EMPTY_BASE');
                const definition = { name: first.name, fields: [fieldDefinition(first.primaryField.contract, tables)] };
                const { step, result } = await write(operation, () => client.createBase(operation.workspaceId, operation.name, [definition]));
                const baseId = returnedId(result.id, 'base');
                if (!Array.isArray(result.tables) || result.tables.length !== 1) fail('WRITE_REQUIRES_RECONCILIATION');
                bases.set(operation.base, baseId);
                const entry = bindTable(first, result.tables[0]);
                bootstrapped.add(identity(first.pack, first.table));
                await append({ event: 'result', step, baseId, table: entry });
            }
        }
        for (const [key, baseId] of bases) manifest.bases.push({ key, baseId });
        for (const operation of plan.operations) {
            if (operation.kind === 'keepTable') {
                const original = input.previous.tables.find((table) => table.pack === operation.pack && table.table === operation.table);
                const entry = { pack: operation.pack, table: operation.table, base: operation.base, tableId: operation.tableId, primaryField: original.primaryField, fields: [] };
                tables.set(identity(entry.pack, entry.table), entry);
                manifest.tables.push(entry);
            } else if (operation.kind === 'createTable' && !bootstrapped.has(identity(operation.pack, operation.table))) {
                const definition = { name: operation.name, fields: [fieldDefinition(operation.primaryField.contract, tables)] };
                const { step, result } = await write(operation, () => client.createTable(bases.get(operation.base), definition));
                const entry = bindTable(operation, result);
                await append({ event: 'result', step, table: entry });
            }
        }
        for (const operation of plan.operations) {
            if (!['createField', 'keepField'].includes(operation.kind)) continue;
            const table = tables.get(identity(operation.pack, operation.table));
            if (!table) fail('UNRESOLVED_TABLE');
            if (operation.kind === 'keepField') table.fields.push({ field: operation.field, fieldId: operation.fieldId, contract: operation.contract });
            else {
                const definition = fieldDefinition(operation.contract, tables);
                const { step, result } = await write(operation, () => client.createField(bases.get(operation.base), table.tableId, definition));
                const fieldId = returnedId(result.id, 'field');
                if (result.name !== definition.name || result.type !== definition.type || manifest.tables.some((entry) => entry.fields.some((field) => field.fieldId === fieldId))) fail('WRITE_REQUIRES_RECONCILIATION');
                const field = { field: operation.field, fieldId, contract: operation.contract };
                table.fields.push(field);
                await append({ event: 'result', step, field });
            }
        }
        const installed = {
            ...input,
            topology: { ...input.topology, bases: input.topology.bases.map((base) => ({ key: base.key, kind: 'existing', baseId: bases.get(base.key) })) },
            previous: manifest, snapshots: [],
        };
        // Capture directly: the new intent needs its first valid snapshots before validation.
        for (const base of installed.topology.bases) installed.snapshots.push(projectSchema(base.baseId, await client.getSchema(base.baseId)));
        const verified = planInstallation(installed);
        if (verified.blockers.length || verified.operations.some((op) => op.kind.startsWith('create'))) fail('POSTFLIGHT_FAILED');
        await append({ event: 'verified', manifest });
        completed = true;
        return { version: 1, status: 'schema-installed', runtimeReady: false, manifest, nextInput: installed, manualSteps: verified.manualSteps, deliveryContracts: verified.deliveryContracts };
    } finally {
        if (journal) await journal.close();
        await lock.close();
        // Keep the lock after failed writes; recovery must reconcile the journal first.
        if (completed || !attemptedWrite) await unlink(join(stateDirectory, 'apply.lock'));
    }
}
