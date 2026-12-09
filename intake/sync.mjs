/**
 * Keep an intake spec in step with the live base. Reads the Requests table's fields and the approved
 * routing definition, then updates the spec's field list and request types without touching the
 * admin's wording. New fields arrive switched off (`ask: false`) so nothing is asked of requesters
 * until the admin writes a question for it.
 */
import { createAirtableReader } from '../airtable/client.mjs';
import { nativeContract, nativeTimingInstalled } from '../native/schema.mjs';
import { ENGINE_FIELDS, IntakeError, SUPPORTED_TYPES, TIMING_FIELDS, TITLE_FIELD, TYPE_FIELD, intakeFingerprint } from './build.mjs';

const fail = (code, detail) => { throw new IntakeError(code, detail); };
const REQUESTS = nativeContract.requests.name;
const CONFIG = nativeContract.configuration;
const configField = (key) => CONFIG.fields.find((field) => field.key === key).name;

const UNSUPPORTED_REASON = {
    multipleRecordLinks: 'linked records cannot be prefilled reliably',
    multipleAttachments: 'attachments cannot be prefilled',
    singleCollaborator: 'collaborator fields are not supported yet; use an email field',
    multipleCollaborators: 'collaborator fields are not supported yet; use an email field',
    dateTime: 'date and time fields are not supported yet; use a date field',
};
const COMPUTED = new Set(['formula', 'rollup', 'multipleLookupValues', 'lookup', 'count', 'autoNumber', 'createdTime',
    'lastModifiedTime', 'createdBy', 'lastModifiedBy', 'button', 'aiText', 'externalSyncSource']);

const DEFAULT_ASK = {
    [TITLE_FIELD]: 'A short name for the request.',
    [TYPE_FIELD]: 'Which kind of request this is.',
};
const humanize = (key) => key.split('-').map((word, index) => (index ? word : word[0].toUpperCase() + word.slice(1))).join(' ');
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Classify one Airtable field: a spec entry draft, an engine field (ignored), or skipped with a reason. */
function classify(field, timing) {
    if (ENGINE_FIELDS.has(field.name) || (timing && TIMING_FIELDS.has(field.name))) return { engine: true };
    if (COMPUTED.has(field.type)) return { skip: 'computed by Airtable' };
    if (!Object.hasOwn(SUPPORTED_TYPES, field.type)) return { skip: UNSUPPORTED_REASON[field.type] ?? `field type ${field.type} is not supported` };
    const entry = { name: field.name, type: field.type };
    if (field.type === 'singleSelect' || field.type === 'multipleSelects') {
        const options = (field.options?.choices ?? []).map((choice) => choice.name);
        if (!options.length) return { skip: 'has no choices yet' };
        if (field.type === 'multipleSelects' && options.some((option) => option.includes(','))) {
            return { skip: 'a choice contains a comma, which a form link cannot carry' };
        }
        entry.options = options;
    }
    return { entry };
}

/**
 * Pure merge. `previous` is the current spec or null for a first sync; `table` is the Requests table from
 * the metadata API; `routing` is the parsed routing definition; `defaults` supplies name, displayName and
 * formUrl when there is no previous spec. Returns { spec, changes, skipped, fingerprint }.
 */
export function syncIntakeSpec({ previous = null, table, routing, defaults = {}, timing = false }) {
    if (!table || !Array.isArray(table.fields)) fail('INTAKE_SYNC_SCHEMA_INVALID');
    if (!routing || !Array.isArray(routing.requestTypes) || !routing.requestTypes.length) fail('INTAKE_SYNC_ROUTING_INVALID');
    for (const name of [TITLE_FIELD, TYPE_FIELD]) {
        if (!table.fields.some((field) => field.name === name)) fail('INTAKE_SYNC_NOT_SWITCHBOARD', name);
    }
    const changes = [];
    const skipped = [];
    const before = new Map((previous?.fields ?? []).map((field) => [field.name, field]));
    const fields = [];
    for (const field of table.fields) {
        const result = classify(field, timing);
        if (result.engine) {
            if (before.has(field.name)) changes.push(`removed ${field.name}: Switchboard writes this field itself`);
            continue;
        }
        if (result.skip) {
            skipped.push({ name: field.name, type: field.type, reason: result.skip });
            if (before.has(field.name)) changes.push(`removed ${field.name}: ${result.skip}`);
            continue;
        }
        const old = before.get(field.name);
        const entry = { ...result.entry, ask: old?.ask ?? DEFAULT_ASK[field.name] ?? false };
        if (old?.required !== undefined) entry.required = old.required;
        if (!old) {
            changes.push(entry.ask === false
                ? `new field ${field.name} (${field.type}): not asked yet. Write a question in "ask" to collect it.`
                : `new field ${field.name} (${field.type})`);
        } else {
            if (old.type !== entry.type) changes.push(`${field.name}: type changed from ${old.type} to ${entry.type}`);
            if (!same(old.options, entry.options)) {
                const added = (entry.options ?? []).filter((option) => !(old.options ?? []).includes(option));
                const gone = (old.options ?? []).filter((option) => !(entry.options ?? []).includes(option));
                changes.push(`${field.name}: choices${added.length ? ` added ${added.join(', ')}` : ''}${gone.length ? ` removed ${gone.join(', ')}` : ''}`);
            }
        }
        fields.push(entry);
    }
    for (const name of before.keys()) {
        if (!table.fields.some((field) => field.name === name)) changes.push(`removed ${name}: no longer in the base`);
    }

    const oldTypes = new Map((previous?.requestTypes ?? []).map((type) => [type.key, type]));
    const inputNames = new Map((routing.inputFields ?? []).map((input) => [input.key, input.name]));
    const requestTypes = routing.requestTypes.map(({ key, lanes = [] }) => {
        const needs = [...new Set(lanes.filter((lane) => lane.enabled !== false)
            .flatMap((lane) => lane.requiredFields ?? []).map((input) => inputNames.get(input) ?? input))];
        let type = oldTypes.get(key);
        if (!type) {
            changes.push(`new request type ${key}: write a description before building`);
            type = { key, label: humanize(key), description: null };
        } else if (!same(type.needs ?? [], needs)) {
            changes.push(`${key}: needed before work can start is now ${needs.join(', ') || 'nothing'}`);
        }
        const { needs: _old, ...rest } = type;
        return needs.length ? { ...rest, needs } : rest;
    });
    for (const key of oldTypes.keys()) {
        if (!routing.requestTypes.some((type) => type.key === key)) changes.push(`removed request type ${key}: no longer routed`);
    }
    if (previous && previous.routingRevision !== routing.revision) {
        changes.push(`routing revision ${previous.routingRevision ?? 'unknown'} -> ${routing.revision}`);
    }

    const base = previous ?? { version: 2, name: defaults.name, displayName: defaults.displayName, formUrl: defaults.formUrl };
    if (!previous && (!defaults.name || !defaults.displayName || !defaults.formUrl)) fail('INTAKE_SYNC_DEFAULTS_REQUIRED');
    const spec = { ...base, version: 2, fields, requestTypes, routingRevision: routing.revision };
    if (spec.source && table.fields.every((field) => field.name !== spec.source.field)) {
        changes.push(`source field ${spec.source.field} is not in the base; add it or remove "source"`);
    }
    if (!previous) changes.unshift(`created spec with ${fields.length} fields and ${requestTypes.length} request types`);
    return { spec, changes, skipped, fingerprint: intakeFingerprint(spec) };
}

/** Read the Requests table and the approved routing definition from a live base. */
export async function readLiveBase({ token, baseId, fetchImpl }) {
    const reader = createAirtableReader({ token, baseId, ...(fetchImpl ? { fetchImpl } : {}) });
    const { tables } = await reader.getSchema();
    const requests = tables.find((table) => table.name === REQUESTS);
    const config = tables.find((table) => table.name === CONFIG.name);
    if (!requests || !config) fail('INTAKE_SYNC_NOT_SWITCHBOARD');
    const ids = Object.fromEntries(['key', 'approved', 'definition'].map((key) => {
        const field = config.fields.find((entry) => entry.name === configField(key));
        if (!field) fail('INTAKE_SYNC_NOT_SWITCHBOARD');
        return [key, field.id];
    }));
    const rows = await reader.listRecords({
        tableId: config.id, fieldIds: Object.values(ids), maxRecords: 50,
        filterByFormula: `{${configField('key')}}='routing'`,
    });
    const approved = rows.filter((row) => row.fields[ids.approved] === 'yes');
    if (approved.length !== 1) fail('INTAKE_SYNC_ROUTING_NOT_APPROVED');
    let routing;
    try { routing = JSON.parse(approved[0].fields[ids.definition]); } catch { fail('INTAKE_SYNC_ROUTING_INVALID'); }
    return { table: requests, routing, timing: nativeTimingInstalled(tables) };
}
