import { createHash } from 'node:crypto';

const INPUT_LIMIT = 100;
const INPUT_TYPES = new Set(['singleLineText', 'multilineText', 'number', 'checkbox']);
const TEXT_TYPES = new Set(['singleLineText', 'multilineText']);
const SCOPE_KEYS = ['tenantId', 'installationId', 'baseId'];
const TABLE_KEYS = ['requests', 'tasks'];
const ID_PATTERNS = {
    base: /^app[A-Za-z0-9]{14}$/,
    table: /^tbl[A-Za-z0-9]{14}$/,
    field: /^fld[A-Za-z0-9]{14}$/,
};

class SchemaError extends TypeError {
    constructor(code, path, message) {
        super(`${path}: ${message}`);
        this.issue = { code, path, message };
    }
}

function fail(code, path, message) {
    throw new SchemaError(code, path, message);
}

function record(value, path) {
    if (value === null || typeof value !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        fail('INVALID_SHAPE', path, 'Expected an object.');
    }
    if (Reflect.ownKeys(value).some((key) => typeof key !== 'string' ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
        fail('INVALID_SHAPE', path, 'Expected plain data properties.');
    }
}

function exactKeys(value, keys, path) {
    record(value, path);
    if (Reflect.ownKeys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
        fail('INVALID_SHAPE', path, 'Unexpected or missing properties.');
    }
}

function array(value, path, limit = Infinity) {
    if (!Array.isArray(value) || value.length > limit) {
        fail('INVALID_SHAPE', path, Number.isFinite(limit) ?
            `Expected an array with no more than ${limit} entries.` : 'Expected an array.');
    }
    // Read the same indexed own values regardless of custom iterator or sparse array.
    const entries = [];
    for (let index = 0; index < value.length; index++) {
        const property = Object.getOwnPropertyDescriptor(value, index);
        if (!property || !Object.hasOwn(property, 'value')) {
            fail('INVALID_SHAPE', `${path}[${index}]`, 'Expected a data entry.');
        }
        entries.push(property.value);
    }
    return entries;
}

function nonBlank(value, path) {
    if (typeof value !== 'string' || !value.trim()) {
        fail('INVALID_VALUE', path, 'Expected a nonblank string.');
    }
}

function scopeKey(value, path) {
    nonBlank(value, path);
    if (value !== value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) {
        fail('INVALID_VALUE', path, 'Expected a key of up to 128 characters without control characters or surrounding whitespace.');
    }
}

function id(value, kind, path) {
    if (typeof value !== 'string' || value.length !== 17 || !ID_PATTERNS[kind].test(value)) {
        fail('INVALID_ID', path, `Expected an Airtable ${kind} ID.`);
    }
}

function unique(seen, value, path, code) {
    if (seen.has(value)) fail(code, path, 'Duplicate identifier or name.');
    seen.add(value);
}

function managedText(name) {
    return { name, type: 'singleLineText', owner: 'managed' };
}

/** Build the fixed Airtable contract plus the customer fields declared by a pack. */
export function buildContract(inputFields) {
    const requestFields = {
        typeKey: { name: 'Request Type', type: 'singleLineText', owner: 'customer' },
        taskLinks: { name: 'Tasks', type: 'multipleRecordLinks', owner: 'managed', linkedTable: 'tasks' },
    };
    const keys = new Set();
    const names = new Set(Object.values(requestFields).map((field) => field.name));
    array(inputFields, 'inputFields', INPUT_LIMIT).forEach((field, index) => {
        const path = `inputFields[${index}]`;
        exactKeys(field, ['key', 'name', 'type'], path);
        scopeKey(field.key, `${path}.key`);
        nonBlank(field.name, `${path}.name`);
        if (!INPUT_TYPES.has(field.type)) fail('UNSUPPORTED_TYPE', `${path}.type`, 'Unsupported request input field type.');
        unique(keys, field.key, `${path}.key`, 'DUPLICATE_KEY');
        unique(names, field.name, `${path}.name`, 'DUPLICATE_NAME');
        requestFields[`input.${field.key}`] = { name: field.name, type: field.type, owner: 'customer' };
    });

    return {
        version: 1,
        tables: {
            requests: { name: 'Requests', fields: requestFields },
            tasks: {
                name: 'Tasks',
                fields: {
                    taskKey: { name: 'Task Key', type: 'multilineText', owner: 'managed' },
                    requestId: managedText('Request ID'),
                    requestLink: {
                        name: 'Request', type: 'multipleRecordLinks', owner: 'managed', linkedTable: 'requests',
                    },
                    laneKey: managedText('Lane Key'),
                    templateKey: managedText('Template Key'),
                    teamKey: managedText('Team Key'),
                    configRevision: managedText('Config Revision'),
                    title: { name: 'Title', type: 'singleLineText', owner: 'customer' },
                    localStatus: { name: 'Local Status', type: 'singleLineText', owner: 'customer' },
                    notes: { name: 'Notes', type: 'multilineText', owner: 'customer' },
                },
            },
        },
    };
}

function contractFingerprint(contract) {
    const normalized = JSON.stringify(contract, (_key, value) =>
        value && typeof value === 'object'
            ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
            : value,
    );
    return createHash('sha256').update(normalized).digest('hex');
}

function indexSchema(schema) {
    record(schema, 'schema');
    const tables = array(schema.tables, 'schema.tables');
    const byId = new Map();
    const fieldIds = new Set();
    tables.forEach((table, index) => {
        const path = `schema.tables[${index}]`;
        record(table, path);
        id(table.id, 'table', `${path}.id`);
        nonBlank(table.name, `${path}.name`);
        if (byId.has(table.id)) fail('DUPLICATE_ID', `${path}.id`, 'Duplicate table ID.');
        const fields = array(table.fields, `${path}.fields`);
        const fieldsById = new Map();
        fields.forEach((field, index) => {
            const pathToField = `${path}.fields[${index}]`;
            record(field, pathToField);
            id(field.id, 'field', `${pathToField}.id`);
            nonBlank(field.name, `${pathToField}.name`);
            nonBlank(field.type, `${pathToField}.type`);
            unique(fieldIds, field.id, `${pathToField}.id`, 'DUPLICATE_ID');
            fieldsById.set(field.id, field);
        });
        byId.set(table.id, { name: table.name, fields, fieldsById, table, path });
    });
    return byId;
}

function verifyPrevious(previous, contract, scope, fingerprint) {
    exactKeys(previous, ['version', ...SCOPE_KEYS, 'contractFingerprint', 'tables'], 'previousBinding');
    if (previous.version !== 1) fail('UNSUPPORTED_VERSION', 'previousBinding.version', 'Unsupported binding version.');
    for (const key of SCOPE_KEYS) {
        if (previous[key] !== scope[key]) fail('SCOPE_MISMATCH', `previousBinding.${key}`, 'Binding scope differs.');
    }
    const pathToFingerprint = 'previousBinding.contractFingerprint';
    if (typeof previous.contractFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(previous.contractFingerprint)) {
        fail('INVALID_VALUE', pathToFingerprint, 'Expected a SHA-256 contract fingerprint.');
    }
    if (previous.contractFingerprint !== fingerprint) {
        fail('CONTRACT_CHANGED', pathToFingerprint, 'The pack field contract changed. Review the schema migration and explicitly rebind.');
    }
    exactKeys(previous.tables, TABLE_KEYS, 'previousBinding.tables');
    const tableIds = new Set();
    const fieldIds = new Set();
    for (const tableKey of TABLE_KEYS) {
        const path = `previousBinding.tables.${tableKey}`;
        const table = previous.tables[tableKey];
        exactKeys(table, ['id', 'fields'], path);
        id(table.id, 'table', `${path}.id`);
        unique(tableIds, table.id, `${path}.id`, 'ALIASED_ID');
        const expectedKeys = Object.keys(contract.tables[tableKey].fields);
        exactKeys(table.fields, expectedKeys, `${path}.fields`);
        for (const key of expectedKeys) {
            const pathToField = `${path}.fields.${key}`;
            id(table.fields[key], 'field', pathToField);
            unique(fieldIds, table.fields[key], pathToField, 'ALIASED_ID');
        }
    }
}

function byName(records, name, path) {
    const matches = Array.from(records).filter((item) => item.name === name);
    if (matches.length === 0) fail('MISSING_NAME', path, 'Required name was not found.');
    if (matches.length > 1) fail('AMBIGUOUS_NAME', path, 'Required name is not unique.');
    return matches[0];
}

function byBoundId(index, boundId, path) {
    const match = index.get(boundId);
    if (!match) fail('MISSING_BOUND_ID', path, 'Previously bound ID was not found.');
    return match;
}

function validatePrimary({ table, fieldsById, path }) {
    id(table.primaryFieldId, 'field', `${path}.primaryFieldId`);
    if (!TEXT_TYPES.has(fieldsById.get(table.primaryFieldId)?.type)) {
        fail('INVALID_PRIMARY_FIELD', `${path}.primaryFieldId`, 'Primary field must be a text field in that table.');
    }
}

function validateLink(field, tableId, inverseId, path) {
    record(field.options, `${path}.options`);
    if (field.options.linkedTableId !== tableId) {
        fail('LINK_TARGET_MISMATCH', path, 'Linked field must target the opposite bound table.');
    }
    if (field.options.inverseLinkFieldId !== inverseId) {
        fail('INVERSE_LINK_MISMATCH', path, 'Inverse link must point to the paired bound field.');
    }
}

/** Validate an untrusted schema and return a complete binding or issues. */
export function bindSchema(input) {
    try {
        record(input, 'input');
        const { schema, inputFields, tenantId, installationId, baseId, previousBinding } = input;
        scopeKey(tenantId, 'tenantId');
        scopeKey(installationId, 'installationId');
        id(baseId, 'base', 'baseId');
        const scope = { tenantId, installationId, baseId };
        const contract = buildContract(inputFields);
        const fingerprint = contractFingerprint(contract);
        const recheck = previousBinding !== undefined;
        if (recheck) verifyPrevious(previousBinding, contract, scope, fingerprint);
        const schemaIndex = indexSchema(schema);
        const resolved = {};
        for (const [key, definition] of Object.entries(contract.tables)) {
            const path = `tables.${key}`;
            resolved[key] = recheck ? byBoundId(schemaIndex, previousBinding.tables[key].id, path) :
                byName(schemaIndex.values(), definition.name, path);
            validatePrimary(resolved[key]);
        }

        const tables = {};
        for (const [tableKey, expected] of Object.entries(contract.tables)) {
            const path = `tables.${tableKey}`;
            const previous = recheck ? previousBinding.tables[tableKey] : null;
            const current = resolved[tableKey];
            const fields = {};
            for (const [key, definition] of Object.entries(expected.fields)) {
                const fieldPath = `${path}.fields.${key}`;
                const field = previous ? byBoundId(current.fieldsById, previous.fields[key], fieldPath) :
                    byName(current.fields, definition.name, fieldPath);
                if (field.type !== definition.type) fail('TYPE_MISMATCH', fieldPath, 'Field type differs from the contract.');
                fields[key] = field.id;
            }
            tables[tableKey] = { id: current.table.id, fields };
        }

        const requestLink = resolved.tasks.fieldsById.get(tables.tasks.fields.requestLink);
        const taskLinks = resolved.requests.fieldsById.get(tables.requests.fields.taskLinks);
        validateLink(requestLink, tables.requests.id, taskLinks.id, 'tables.tasks.fields.requestLink');
        validateLink(taskLinks, tables.tasks.id, requestLink.id, 'tables.requests.fields.taskLinks');

        return { ok: true, issues: [], binding: { version: 1, ...scope, contractFingerprint: fingerprint, tables } };
    } catch (error) {
        if (!(error instanceof SchemaError)) throw error;
        return { ok: false, issues: [error.issue], binding: null };
    }
}
