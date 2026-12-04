import { createHash } from 'node:crypto';
import { PreviewError, validatePack } from '../airtable/preview.mjs';

const TABLE_COLUMNS = {
    workflows: ['key', 'enabled'],
    teams: ['key'],
    inputs: ['key', 'name', 'type'],
    lanes: ['key', 'workflowKey', 'teamKey', 'enabled'],
    conditions: ['key', 'laneKey', 'fieldKey', 'op'],
    requirements: ['key', 'laneKey', 'fieldKey'],
    templates: ['key', 'laneKey'],
};
const PUBLICATION_KIND = 'intakeaxis-publication';
const MAX_ROWS = 1000;
const MAX_KEY_LENGTH = 128;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export class ConfigError extends Error {
    constructor(code, path) {
        super(code + ' at ' + path);
        this.name = 'ConfigError';
        this.code = code;
        this.path = path;
    }
}

function fail(code, path) {
    throw new ConfigError(code, path);
}

function plainObject(value) {
    return value !== null && typeof value === 'object' &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function dataProperty(value, key) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    return property?.enumerable && Object.hasOwn(property, 'value');
}

function exactShape(value, keys, path) {
    if (!plainObject(value) || Reflect.ownKeys(value).length !== keys.length ||
        !keys.every((key) => dataProperty(value, key))) {
        fail('INVALID_SHAPE', path);
    }
}

function denseArray(value, path, maximum) {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
        fail('INVALID_SHAPE', path);
    }
    if (value.length > maximum) fail('ROW_LIMIT', path);
    if (Reflect.ownKeys(value).length !== value.length + 1) fail('INVALID_SHAPE', path);
    for (let index = 0; index < value.length; index++) {
        if (!dataProperty(value, index)) fail('INVALID_SHAPE', path + '[' + index + ']');
    }
    return value;
}

function isScalar(value) {
    return typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
}

export function canonicalStringify(value) {
    // Sort keys explicitly because JSON.stringify enumerates integer-like keys numerically.
    const ancestors = new Set();
    function encode(item) {
        if (item === null || isScalar(item)) return JSON.stringify(item);
        if (typeof item !== 'object' || ancestors.has(item)) fail('INVALID_SHAPE', 'value');
        ancestors.add(item);
        let result;
        if (Array.isArray(item)) {
            result = '[' + denseArray(item, 'value', Infinity).map(encode).join(',') + ']';
        } else {
            const keys = Object.keys(item).sort();
            exactShape(item, keys, 'value');
            result = '{' + keys.map((key) => JSON.stringify(key) + ':' + encode(item[key])).join(',') + '}';
        }
        ancestors.delete(item);
        return result;
    }
    return encode(value);
}

function validateKey(value, path) {
    if (typeof value !== 'string' || !value.length || value.length > MAX_KEY_LENGTH ||
        value !== value.trim() || CONTROL_CHARACTERS.test(value)) {
        fail('INVALID_KEY', path);
    }
}

function normalizeRow(row, table, columns, path) {
    const comparison = table === 'conditions' && plainObject(row) && dataProperty(row, 'op') &&
        ['equals', 'notEquals'].includes(row.op);
    exactShape(row, comparison ? [...columns, 'value'] : columns, path);
    for (const column of columns) {
        if (column === 'key' || column.endsWith('Key')) validateKey(row[column], path + '.' + column);
    }

    if (table === 'workflows' || table === 'lanes') {
        if (typeof row.enabled !== 'boolean') fail('INVALID_ENABLED', path + '.enabled');
    }
    if (table === 'inputs') {
        if (typeof row.name !== 'string' || !row.name.trim()) fail('INVALID_NAME', path + '.name');
        if (!['singleLineText', 'multilineText', 'number', 'checkbox'].includes(row.type)) {
            fail('UNSUPPORTED_TYPE', path + '.type');
        }
    }
    if (table === 'conditions') {
        if (!comparison && row.op !== 'present') fail('UNSUPPORTED_PREDICATE', path + '.op');
        if (comparison && (!isScalar(row.value) ||
            (typeof row.value === 'string' && (!row.value.trim() || row.value.length > 4096)))) {
            fail('INVALID_VALUE', path + '.value');
        }
    }

    const encoded = canonicalStringify(row);
    return { path, encoded, row: JSON.parse(encoded) };
}

function orderedTables(draft) {
    exactShape(draft, ['version', 'name', 'tenantId', 'installationId', 'tables'], 'draft');
    if (draft.version !== 1) fail('UNSUPPORTED_VERSION', 'draft.version');
    if (typeof draft.name !== 'string' || !draft.name.trim() || draft.name.length > 128) {
        fail('INVALID_NAME', 'draft.name');
    }
    validateKey(draft.tenantId, 'draft.tenantId');
    validateKey(draft.installationId, 'draft.installationId');
    exactShape(draft.tables, Object.keys(TABLE_COLUMNS), 'draft.tables');

    const ordered = {};
    for (const [table, columns] of Object.entries(TABLE_COLUMNS)) {
        const path = 'draft.tables.' + table;
        ordered[table] = denseArray(draft.tables[table], path, MAX_ROWS)
            .map((row, index) => normalizeRow(row, table, columns, path + '[' + index + ']'))
            .sort((left, right) => {
                if (left.encoded < right.encoded) return -1;
                if (left.encoded > right.encoded) return 1;
                return 0;
            });
    }
    return ordered;
}

function insert(index, identity, value, path) {
    if (index.has(identity)) fail('DUPLICATE_KEY', path);
    index.set(identity, value);
}

function lookup(index, identity, path) {
    if (!index.has(identity)) fail('UNKNOWN_REFERENCE', path);
    return index.get(identity);
}

function compileTables(tables) {
    const workflows = new Map();
    const teams = new Map();
    const inputs = new Map();
    const lanes = new Map();
    const conditions = new Map();
    const requirements = new Map();

    for (const { row, path } of tables.workflows) {
        insert(workflows, row.key, { path, enabled: row.enabled, type: { key: row.key, lanes: [] } }, path + '.key');
    }
    if (!workflows.size) fail('EMPTY_WORKFLOWS', 'draft.tables.workflows');
    for (const { row, path } of tables.teams) insert(teams, row.key, row, path + '.key');
    for (const { row, path } of tables.inputs) insert(inputs, row.key, { ...row }, path + '.key');

    for (const { row, path } of tables.lanes) {
        const { key, workflowKey, teamKey, enabled } = row;
        const workflow = lookup(workflows, workflowKey, path + '.workflowKey');
        lookup(teams, teamKey, path + '.teamKey');
        const lane = {
            key, enabled: enabled && workflow.enabled, teamKey, match: [], requiredFields: [], taskTemplates: [],
        };
        insert(lanes, key, { path, lane, fields: new Set(), templates: new Set() }, path + '.key');
        workflow.type.lanes.push(lane);
    }

    for (const { row, path } of tables.conditions) {
        const { key, laneKey, fieldKey, op, value } = row;
        insert(conditions, key, row, path + '.key');
        const { lane } = lookup(lanes, laneKey, path + '.laneKey');
        lookup(inputs, fieldKey, path + '.fieldKey');
        const predicate = { field: fieldKey, op };
        if (op !== 'present') predicate.value = value;
        lane.match.push(predicate);
    }

    for (const { row, path } of tables.requirements) {
        const { key, laneKey, fieldKey } = row;
        insert(requirements, key, row, path + '.key');
        const { lane, fields } = lookup(lanes, laneKey, path + '.laneKey');
        lookup(inputs, fieldKey, path + '.fieldKey');
        if (fields.has(fieldKey)) fail('DUPLICATE_REQUIREMENT', path + '.fieldKey');
        fields.add(fieldKey);
        lane.requiredFields.push(fieldKey);
    }

    for (const { row, path } of tables.templates) {
        const { lane, templates } = lookup(lanes, row.laneKey, path + '.laneKey');
        if (templates.has(row.key)) fail('DUPLICATE_KEY', path + '.key');
        templates.add(row.key);
        lane.taskTemplates.push(row.key);
    }

    const requestTypes = [];
    for (const { path, type } of workflows.values()) {
        if (!type.lanes.length) fail('MISSING_LANE', path);
        requestTypes.push(type);
    }
    for (const { path, lane } of lanes.values()) {
        if (!lane.taskTemplates.length) fail('MISSING_TEMPLATE', path);
    }
    return { inputFields: [...inputs.values()], requestTypes };
}

function buildPublication(draft) {
    const tables = orderedTables(draft);
    const { inputFields, requestTypes } = compileTables(tables);
    const source = {
        ...draft,
        tables: Object.fromEntries(Object.entries(tables).map(([table, entries]) =>
            [table, entries.map(({ row }) => row)])),
    };
    const { name, tenantId, installationId } = source;
    const pack = {
        version: 1, name, inputFields,
        config: { version: 1, revision: 'pending', tenantId, installationId, requestTypes },
    };
    try {
        validatePack(pack);
    } catch (error) {
        if (!(error instanceof PreviewError)) throw error;
        fail(error.code, 'draft.tables');
    }

    const canonicalSource = canonicalStringify(source);
    pack.config.revision = 'cfg-' + createHash('sha256').update(canonicalSource).digest('hex');
    return { version: 1, kind: PUBLICATION_KIND, source: JSON.parse(canonicalSource), pack };
}

export function compileDraft(draft) {
    return buildPublication(draft).pack;
}

function freezeTree(value) {
    if (value !== null && typeof value === 'object') {
        Object.values(value).forEach(freezeTree);
        Object.freeze(value);
    }
    return value;
}

export function publishDraft(draft) {
    return freezeTree(buildPublication(draft));
}

function matchesExpected(value, expected) {
    if (expected === null || typeof expected !== 'object') return value === expected;
    if (Array.isArray(expected)) {
        if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
            value.length !== expected.length || Reflect.ownKeys(value).length !== expected.length + 1) return false;
    } else if (!plainObject(value) || Reflect.ownKeys(value).length !== Object.keys(expected).length) {
        return false;
    }

    return Object.keys(expected).every((key) => dataProperty(value, key) && matchesExpected(value[key], expected[key]));
}

export function verifyPublication(publication) {
    exactShape(publication, ['version', 'kind', 'source', 'pack'], 'publication');
    if (publication.version !== 1 || publication.kind !== PUBLICATION_KIND) {
        fail('INVALID_PUBLICATION', 'publication');
    }
    const verified = publishDraft(publication.source);
    if (!matchesExpected(publication.source, verified.source)) fail('PUBLICATION_MISMATCH', 'publication.source');
    if (!matchesExpected(publication.pack, verified.pack)) fail('PUBLICATION_MISMATCH', 'publication.pack');
    return verified;
}
