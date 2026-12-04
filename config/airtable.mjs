import { compileDraft, ConfigError } from './compiler.mjs';

const MAX_RECORDS = 1000;
const ID_PATTERNS = {
    base: /^app[A-Za-z0-9]{14}$/,
    table: /^tbl[A-Za-z0-9]{14}$/,
    field: /^fld[A-Za-z0-9]{14}$/,
    record: /^rec[A-Za-z0-9]{14}$/,
};
const TABLE_FIELDS = {
    workflows: ['IA Workflows', ['key', 'enabled']],
    teams: ['IA Teams', ['key']],
    inputs: ['IA Inputs', ['key', 'name', 'type']],
    lanes: ['IA Lanes', ['key', 'workflowKey', 'teamKey', 'enabled']],
    conditions: ['IA Conditions', ['key', 'laneKey', 'fieldKey', 'op', 'value']],
    requirements: ['IA Requirements', ['key', 'laneKey', 'fieldKey']],
    templates: ['IA Templates', ['key', 'laneKey']],
};
const SCOPE_KEYS = ['baseId', 'tenantId', 'installationId'];

function fail(code, path) {
    throw new ConfigError(code, path);
}

export function configurationContract() {
    const tables = {};
    for (const [tableKey, [name, fieldKeys]] of Object.entries(TABLE_FIELDS)) {
        const fields = {};
        for (const key of fieldKeys) {
            const type = key === 'enabled' ? 'checkbox' : key === 'value' ? 'multilineText' : 'singleLineText';
            fields[key] = { name: key, type };
        }
        tables[tableKey] = { name, fields };
    }
    return { tables };
}

function plainObject(value, path) {
    if (value === null || typeof value !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        fail('INVALID_SHAPE', path);
    }
    for (const key of Reflect.ownKeys(value)) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !property.enumerable || !Object.hasOwn(property, 'value')) {
            fail('INVALID_SHAPE', path);
        }
    }
}

function exactKeys(value, keys, path) {
    plainObject(value, path);
    if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
        fail('INVALID_SHAPE', path);
    }
}

function entries(value, path, limit = Infinity) {
    if (!Array.isArray(value) || value.length > limit || Reflect.ownKeys(value).length !== value.length + 1) {
        fail('INVALID_SHAPE', path);
    }
    const rows = [];
    for (let index = 0; index < value.length; index++) {
        const property = Object.getOwnPropertyDescriptor(value, index);
        if (!property?.enumerable || !Object.hasOwn(property, 'value')) fail('INVALID_SHAPE', path);
        rows.push(property.value);
    }
    return rows;
}

function requireId(value, type, path) {
    if (typeof value !== 'string' || value.length !== 17 || !ID_PATTERNS[type].test(value)) {
        fail('INVALID_ID', path);
    }
}

function text(value, path) {
    if (typeof value !== 'string' || !value.trim()) fail('INVALID_VALUE', path);
}

function requireScope({ baseId, tenantId, installationId }) {
    requireId(baseId, 'base', 'baseId');
    for (const [path, key] of Object.entries({ tenantId, installationId })) {
        text(key, path);
        if (key.length > 128 || key.trim() !== key || /[\u0000-\u001f\u007f]/.test(key)) {
            fail('INVALID_VALUE', path);
        }
    }
}

function addUnique(seen, id, code, path) {
    if (seen.has(id)) fail(code, path);
    seen.add(id);
}

function indexSchema(schema) {
    plainObject(schema, 'schema');
    const tables = new Map();
    const allFieldIds = new Set();
    entries(schema.tables, 'schema.tables').forEach((table, index) => {
        const path = 'schema.tables[' + index + ']';
        plainObject(table, path);
        requireId(table.id, 'table', path + '.id');
        text(table.name, path + '.name');
        if (tables.has(table.id)) fail('DUPLICATE_ID', path + '.id');
        const fields = new Map();
        entries(table.fields, path + '.fields').forEach((field, fieldIndex) => {
            const fieldPath = path + '.fields[' + fieldIndex + ']';
            plainObject(field, fieldPath);
            requireId(field.id, 'field', fieldPath + '.id');
            text(field.name, fieldPath + '.name');
            text(field.type, fieldPath + '.type');
            addUnique(allFieldIds, field.id, 'DUPLICATE_ID', fieldPath + '.id');
            fields.set(field.id, field);
        });
        tables.set(table.id, { ...table, fields });
    });
    return tables;
}

function validatePrevious(previous, scope, contract) {
    if (previous === undefined) return undefined;
    exactKeys(previous, ['version', ...SCOPE_KEYS, 'tables'], 'previousBinding');
    if (previous.version !== 1) fail('UNSUPPORTED_VERSION', 'previousBinding.version');
    for (const key of SCOPE_KEYS) {
        if (previous[key] !== scope[key]) fail('SCOPE_MISMATCH', 'previousBinding.' + key);
    }
    exactKeys(previous.tables, Object.keys(contract.tables), 'previousBinding.tables');
    const tableIds = new Set();
    const fieldIds = new Set();
    for (const [tableKey, definition] of Object.entries(contract.tables)) {
        const path = 'previousBinding.tables.' + tableKey;
        const table = previous.tables[tableKey];
        exactKeys(table, ['id', 'fields'], path);
        requireId(table.id, 'table', path + '.id');
        addUnique(tableIds, table.id, 'ALIASED_ID', path + '.id');
        const fieldKeys = Object.keys(definition.fields);
        exactKeys(table.fields, fieldKeys, path + '.fields');
        for (const key of fieldKeys) {
            const fieldPath = path + '.fields.' + key;
            requireId(table.fields[key], 'field', fieldPath);
            addUnique(fieldIds, table.fields[key], 'ALIASED_ID', fieldPath);
        }
    }
    return structuredClone(previous);
}

function resolve(index, boundId, expectedName, path) {
    if (boundId !== undefined) {
        const match = index.get(boundId);
        if (!match) fail('MISSING_BOUND_ID', path);
        return match;
    }
    const matches = [...index.values()].filter(({ name }) => name === expectedName);
    if (matches.length === 0) fail('MISSING_NAME', path);
    if (matches.length > 1) fail('AMBIGUOUS_NAME', path);
    return matches[0];
}

function resolveBinding(schema, scope, contract, previous) {
    const metadata = indexSchema(schema);
    const tables = {};
    for (const [key, definition] of Object.entries(contract.tables)) {
        const path = 'tables.' + key;
        const saved = previous?.tables[key];
        const table = resolve(metadata, saved?.id, definition.name, path);
        requireId(table.primaryFieldId, 'field', path + '.primaryFieldId');
        if (table.fields.get(table.primaryFieldId)?.type !== 'singleLineText') {
            fail('INVALID_PRIMARY_FIELD', path + '.primaryFieldId');
        }
        const fields = {};
        for (const [fieldKey, spec] of Object.entries(definition.fields)) {
            const fieldPath = path + '.fields.' + fieldKey;
            const field = resolve(table.fields, saved?.fields[fieldKey], spec.name, fieldPath);
            if (field.type !== spec.type) fail('TYPE_MISMATCH', fieldPath);
            fields[fieldKey] = field.id;
        }
        tables[key] = { id: table.id, fields };
    }
    return { version: 1, ...scope, tables };
}

export function bindConfiguration(input) {
    plainObject(input, 'input');
    const { schema, baseId, tenantId, installationId, previousBinding } = input;
    const scope = { baseId, tenantId, installationId };
    requireScope(scope);
    const contract = configurationContract();
    const previous = validatePrevious(previousBinding, scope, contract);
    return resolveBinding(schema, scope, contract, previous);
}

async function scan(reader, binding, contract) {
    const tables = {};
    for (const [tableKey, { id: tableId, fields }] of Object.entries(binding.tables)) {
        const path = 'tables.' + tableKey;
        const fieldIds = Object.values(fields);
        const records = await reader.listRecords({ tableId, fieldIds, maxRecords: MAX_RECORDS });
        const rows = new Map();
        entries(records, path, MAX_RECORDS).forEach((record, index) => {
            const rowPath = path + '[' + index + ']';
            exactKeys(record, ['id', 'fields'], rowPath);
            requireId(record.id, 'record', rowPath + '.id');
            if (rows.has(record.id)) fail('DUPLICATE_ID', rowPath + '.id');
            plainObject(record.fields, rowPath + '.fields');
            if (Object.keys(record.fields).some((id) => !fieldIds.includes(id))) {
                fail('UNMAPPED_FIELD', rowPath + '.fields');
            }
            const cells = {};
            for (const [key, id] of Object.entries(fields)) {
                if (!Object.hasOwn(record.fields, id)) continue;
                const cell = record.fields[id];
                const expectedType = contract.tables[tableKey].fields[key].type === 'checkbox' ? 'boolean' : 'string';
                if (typeof cell !== expectedType) fail('INVALID_CELL', rowPath + '.' + key);
                cells[key] = cell;
            }
            rows.set(record.id, cells);
        });
        tables[tableKey] = rows;
    }
    return tables;
}

function compareScans(first, second) {
    for (const [key, rows] of Object.entries(first)) {
        const other = second[key];
        if (rows.size !== other.size || [...rows].some(([id, cells]) =>
            JSON.stringify(cells) !== JSON.stringify(other.get(id)))) {
            fail('CONFIGURATION_CHANGED', 'tables.' + key);
        }
    }
}

function scalar(cell, path) {
    let value;
    try {
        value = JSON.parse(cell);
    } catch {
        fail('INVALID_CELL', path);
    }
    if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) {
        fail('INVALID_CELL', path);
    }
    return value;
}

function normalize(scanResult, contract) {
    const tables = {};
    for (const [tableKey, rows] of Object.entries(scanResult)) {
        tables[tableKey] = Array.from(rows.values(), (cells, index) => {
            const row = {};
            for (const [key, spec] of Object.entries(contract.tables[tableKey].fields)) {
                const path = 'tables.' + tableKey + '[' + index + '].' + key;
                const present = Object.hasOwn(cells, key);
                if (key === 'value' && cells.op === 'present') {
                    if (present) fail('UNEXPECTED_CELL', path);
                    continue;
                }
                if (!present && spec.type !== 'checkbox') fail('MISSING_CELL', path);
                row[key] = key === 'value' ? scalar(cells[key], path) : cells[key] ?? false;
            }
            return row;
        });
    }
    return tables;
}

export async function captureDraft(input) {
    plainObject(input, 'input');
    const { reader, name, tenantId, installationId, binding } = input;
    if (typeof reader?.getSchema !== 'function' || typeof reader.listRecords !== 'function') {
        fail('INVALID_READER', 'reader');
    }
    text(name, 'name');
    if (name.length > 128) fail('INVALID_VALUE', 'name');
    const scope = { baseId: reader.baseId, tenantId, installationId };
    requireScope(scope);
    const contract = configurationContract();
    const previous = validatePrevious(binding, scope, contract);
    const bound = resolveBinding(await reader.getSchema(), scope, contract, previous);

    // Compare complete reads by record identity and projected cells, ignoring API row order.
    const first = await scan(reader, bound, contract);
    const second = await scan(reader, bound, contract);
    compareScans(first, second);

    const schema = await reader.getSchema();
    if (reader.baseId !== scope.baseId) fail('CONFIGURATION_CHANGED', 'baseId');
    try {
        resolveBinding(schema, scope, contract, bound);
    } catch (error) {
        if (error instanceof ConfigError) fail('CONFIGURATION_CHANGED', error.path);
        throw error;
    }

    const draft = { version: 1, name, tenantId, installationId, tables: normalize(first, contract) };
    const pack = compileDraft(draft);
    return { draft, binding: bound, pack };
}
