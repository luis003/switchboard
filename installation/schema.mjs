/**
 * Versioned, local-only Switchboard installation input contract.
 * Validators return normalized copies suitable for deterministic planning.
 */

export const installationLimits = Object.freeze({
    packs: 16, bases: 16, tables: 32, fields: 100, forms: 16,
    snapshotTables: 128, snapshotFields: 256, totalTables: 512, totalFields: 4096,
});
const limits = installationLimits;

const idPatterns = {
    base: /^app[A-Za-z0-9]{14}$/,
    workspace: /^wsp[A-Za-z0-9]{14}$/,
    table: /^tbl[A-Za-z0-9]{14}$/,
    field: /^fld[A-Za-z0-9]{14}$/,
};

const placements = new Set(['core', 'shared', 'separate', 'either']);
const managedTypes = new Set(['singleLineText', 'multilineText', 'number', 'multipleRecordLinks']);

export class InstallationError extends TypeError {
    constructor(code, path) {
        super(code + ' at ' + path);
        this.code = code;
        this.path = path;
    }
}

function fail(code, path) {
    throw new InstallationError(code, path);
}

function record(value, required, path, optional = []) {
    if (value === null || typeof value !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID_OBJECT', path);
    const properties = Reflect.ownKeys(value);
    const allowed = new Set([...required, ...optional]);
    if (properties.some((key) => !allowed.has(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')) ||
        required.some((key) => !Object.hasOwn(value, key))) {
        fail('INVALID_PROPERTIES', path);
    }
}

function entries(values, limit, path, parse) {
    if (!Array.isArray(values) || Object.getPrototypeOf(values) !== Array.prototype) fail('INVALID_ARRAY', path);
    if (values.length > limit) fail('LIMIT_EXCEEDED', path);
    if (Reflect.ownKeys(values).length !== values.length + 1) fail('INVALID_ARRAY', path);
    const result = [];
    for (let i = 0; i < values.length; i++) {
        const itemPath = path + '[' + i + ']';
        const property = Object.getOwnPropertyDescriptor(values, i);
        if (!property || !Object.hasOwn(property, 'value')) fail('INVALID_ARRAY', itemPath);
        result.push(parse(property.value, itemPath));
    }
    return result;
}

function version(value, path) {
    if (value !== 1) fail('UNSUPPORTED_VERSION', path + '.version');
}

function revision(value, path) {
    if (!Number.isSafeInteger(value) || value < 1) fail('INVALID_REVISION', path);
    return value;
}

function key(value, path) {
    if (typeof value !== 'string' || !/^[a-z][A-Za-z0-9-]{0,63}$/.test(value) ||
        value !== value.trim() || value === 'prototype' || Object.hasOwn(Object.prototype, value)) {
        fail('INVALID_KEY', path);
    }
    return value;
}

function name(value, path) {
    if (typeof value !== 'string' || !value || value.length > 128 ||
        value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) fail('INVALID_NAME', path);
    return value;
}

function id(value, kind, path) {
    if (typeof value !== 'string' || value.length !== 17 || !idPatterns[kind].test(value)) fail('INVALID_ID', path);
    return value;
}

function unique(items, getKey, path, code) {
    const seen = new Set();
    for (const item of items) {
        const value = getKey(item);
        if (seen.has(value)) fail(code, path);
        seen.add(value);
    }
    return items;
}

export function foldedName(value) {
    return value.normalize('NFC').toLowerCase();
}

export function tableKey(pack, table) {
    return pack + '/' + table;
}

function sorted(items, getKey) {
    return items.sort((left, right) => {
        const a = getKey(left);
        const b = getKey(right);
        if (a < b) return -1;
        return a === b ? 0 : 1;
    });
}

function keyed(items, path) {
    return sorted(unique(items, (item) => item.key, path, 'DUPLICATE_KEY'), (item) => item.key);
}

function targetReference(value, path) {
    record(value, ['pack', 'table'], path);
    return { pack: key(value.pack, path + '.pack'), table: key(value.table, path + '.table') };
}

function fieldContract(field, path, source) {
    const { type } = field;
    const contract = { name: name(field.name, path + '.name'), type };
    if (!managedTypes.has(type)) {
        // Non-managed snapshot fields may be an opaque customer field type.
        if (source !== 'snapshot' || typeof type !== 'string' || type.length > 64 ||
            !/^[A-Za-z][A-Za-z0-9]*$/.test(type) || type !== type.trim()) fail('UNSUPPORTED_TYPE', path + '.type');
    }
    const optionsPath = path + '.options';
    if (type === 'number') {
        record(field.options, ['precision'], optionsPath);
        const { precision } = field.options;
        if (!Number.isInteger(precision) || precision < 0 || precision > 8) fail('INVALID_OPTIONS', optionsPath);
        contract.options = { precision };
    } else if (type === 'multipleRecordLinks') {
        if (source === 'snapshot') {
            record(field.options, ['linkedTableId'], optionsPath);
            contract.options = { linkedTableId: id(field.options.linkedTableId, 'table', optionsPath + '.linkedTableId') };
        } else {
            const placementKeys = source === 'pack' ? ['crossBase'] : [];
            record(field.options, ['target', ...placementKeys], optionsPath);
            contract.options = { target: targetReference(field.options.target, optionsPath + '.target') };
            if (source === 'pack') {
                const { crossBase } = field.options;
                if (crossBase !== 'reject' && crossBase !== 'delivery') fail('INVALID_OPTIONS', optionsPath);
                contract.options.crossBase = crossBase;
            }
        }
    } else if (Object.hasOwn(field, 'options')) {
        fail('UNSUPPORTED_OPTIONS', optionsPath);
    }
    return contract;
}

function declaredField(field, path) {
    record(field, ['key', 'name', 'type'], path, ['options']);
    return { key: key(field.key, path + '.key'), ...fieldContract(field, path, 'pack') };
}

function declaredTable(table, path) {
    record(table, ['key', 'name', 'primaryField', 'fields'], path);
    const fieldsPath = path + '.fields';
    const fields = keyed(entries(table.fields, limits.fields, fieldsPath, declaredField), fieldsPath);
    unique(fields, (field) => foldedName(field.name), fieldsPath, 'DUPLICATE_NAME');
    const primaryField = key(table.primaryField, path + '.primaryField');
    if (fields.find((field) => field.key === primaryField)?.type !== 'singleLineText') {
        fail('INVALID_PRIMARY_FIELD', path + '.primaryField');
    }
    return { key: key(table.key, path + '.key'), name: name(table.name, path + '.name'), primaryField, fields };
}

function declaredForm(form, path) {
    record(form, ['key', 'name', 'table', 'fields'], path);
    const fieldsPath = path + '.fields';
    const fields = unique(entries(form.fields, limits.fields, fieldsPath, key), (field) => field, fieldsPath, 'DUPLICATE_KEY');
    if (!fields.length) fail('INVALID_FORM', fieldsPath);
    return { key: key(form.key, path + '.key'), name: name(form.name, path + '.name'), table: key(form.table, path + '.table'), fields };
}

function declaredPack(pack, path) {
    record(pack, ['version', 'key', 'revision', 'placement', 'tables', 'forms'], path);
    version(pack.version, path);
    const packKey = key(pack.key, path + '.key');
    if (!placements.has(pack.placement) || (packKey === 'core') !== (pack.placement === 'core')) {
        fail('INVALID_PLACEMENT', path + '.placement');
    }
    const tablesPath = path + '.tables';
    const formsPath = path + '.forms';
    const tables = keyed(entries(pack.tables, limits.tables, tablesPath, declaredTable), tablesPath);
    if (!tables.length) fail('PACK_REQUIRES_TABLE', tablesPath);
    const forms = keyed(entries(pack.forms, limits.forms, formsPath, declaredForm), formsPath);
    return { version: 1, key: packKey, revision: revision(pack.revision, path + '.revision'), placement: pack.placement, tables, forms };
}

function baseSlot(slot, path) {
    record(slot, ['key', 'kind'], path, ['name', 'baseId', 'workspaceId']);
    const slotKey = key(slot.key, path + '.key');
    if (slot.kind === 'new') {
        record(slot, ['key', 'kind', 'name', 'workspaceId'], path);
        return { key: slotKey, kind: 'new', name: name(slot.name, path + '.name'), workspaceId: id(slot.workspaceId, 'workspace', path + '.workspaceId') };
    }
    if (slot.kind === 'existing') {
        record(slot, ['key', 'kind', 'baseId'], path);
        return { key: slotKey, kind: 'existing', baseId: id(slot.baseId, 'base', path + '.baseId') };
    }
    fail('INVALID_BASE_KIND', path + '.kind');
}

function placement(value, path) {
    record(value, ['pack', 'base'], path);
    return { pack: key(value.pack, path + '.pack'), base: key(value.base, path + '.base') };
}

function readTopology(topology, packs) {
    record(topology, ['version', 'bases', 'placements', 'extension'], 'topology');
    version(topology.version, 'topology');
    const bases = keyed(entries(topology.bases, limits.bases, 'topology.bases', baseSlot), 'topology.bases');
    unique(bases.filter((base) => base.kind === 'existing'), (base) => base.baseId, 'topology.bases', 'DUPLICATE_ACTUAL_ID');
    unique(bases.filter((base) => base.kind === 'new'), (base) => base.workspaceId + '/' + foldedName(base.name), 'topology.bases', 'DUPLICATE_NAME');
    const selected = sorted(unique(entries(topology.placements, limits.packs, 'topology.placements', placement),
        (entry) => entry.pack, 'topology.placements', 'DUPLICATE_KEY'), (entry) => entry.pack);
    const byPack = new Map(selected.map((entry) => [entry.pack, entry.base]));
    const usedBases = new Set(byPack.values());
    if (byPack.size !== packs.length || usedBases.size !== bases.length ||
        !bases.every((base) => usedBases.has(base.key))) fail('INVALID_TOPOLOGY', 'topology');
    const coreBase = byPack.get('core');
    for (const pack of packs) {
        const base = byPack.get(pack.key);
        if (!base || (pack.placement === 'shared' && base !== coreBase) ||
            (pack.placement === 'separate' && base === coreBase)) fail('INVALID_PLACEMENT', 'topology.placements');
    }
    const { extension } = topology;
    if (extension !== 'none' && extension !== 'marketplace') fail('INVALID_EXTENSION', 'topology.extension');
    return { version: 1, bases, placements: selected, extension };
}

function enforceTotals(tables, path) {
    if (tables.length > limits.totalTables ||
        tables.reduce((sum, table) => sum + table.fields.length, 0) > limits.totalFields) fail('LIMIT_EXCEEDED', path);
}

function validateDeclarations(packs, topology) {
    const placement = new Map(topology.placements.map(({ pack, base }) => [pack, base]));
    const declarations = packs.flatMap((pack) => pack.tables.map((table) => ({ pack: pack.key, ...table })));
    enforceTotals(declarations, 'packs');
    const tables = new Map(declarations.map((table) => [tableKey(table.pack, table.key), table]));
    unique(declarations, (table) => placement.get(table.pack) + '/' + foldedName(table.name), 'packs', 'DUPLICATE_NAME');
    for (const { fields } of declarations) {
        for (const field of fields) {
            if (field.type !== 'multipleRecordLinks') continue;
            const { pack, table } = field.options.target;
            if (!tables.has(tableKey(pack, table))) fail('UNKNOWN_LINK_TARGET', 'packs');
        }
    }
    for (const pack of packs) {
        for (const form of pack.forms) {
            const fields = tables.get(tableKey(pack.key, form.table))?.fields;
            if (!fields || !form.fields.every((key) => fields.some((field) => field.key === key))) {
                fail('UNKNOWN_FORM_FIELD', 'packs');
            }
        }
    }
}

function snapshotField(field, path) {
    record(field, ['id', 'name', 'type'], path, ['options']);
    return { id: id(field.id, 'field', path + '.id'), ...fieldContract(field, path, 'snapshot') };
}

function snapshotTable(table, path) {
    record(table, ['id', 'name', 'primaryFieldId', 'fields'], path);
    const fields = sorted(entries(table.fields, limits.snapshotFields, path + '.fields', snapshotField), (field) => field.id);
    unique(fields, (field) => foldedName(field.name), path + '.fields', 'DUPLICATE_NAME');
    const primaryFieldId = id(table.primaryFieldId, 'field', path + '.primaryFieldId');
    if (!fields.some((field) => field.id === primaryFieldId)) fail('INVALID_PRIMARY_FIELD', path + '.primaryFieldId');
    return { id: id(table.id, 'table', path + '.id'), name: name(table.name, path + '.name'), primaryFieldId, fields };
}

function readSnapshot(snapshot, path) {
    record(snapshot, ['version', 'baseId', 'tables'], path);
    version(snapshot.version, path);
    const tables = sorted(entries(snapshot.tables, limits.snapshotTables, path + '.tables', snapshotTable), (table) => table.id);
    unique(tables, (table) => foldedName(table.name), path + '.tables', 'DUPLICATE_NAME');
    const tableIds = new Set(tables.map((table) => table.id));
    for (const table of tables) {
        for (const field of table.fields) {
            if (field.type === 'multipleRecordLinks' && !tableIds.has(field.options.linkedTableId)) {
                fail('UNKNOWN_SNAPSHOT_LINK_TARGET', path + '.tables');
            }
        }
    }
    return { version: 1, baseId: id(snapshot.baseId, 'base', path + '.baseId'), tables };
}

function readSnapshots(value, topology) {
    const snapshots = sorted(unique(entries(value, limits.bases, 'snapshots', readSnapshot),
        (snapshot) => snapshot.baseId, 'snapshots', 'DUPLICATE_ACTUAL_ID'), (snapshot) => snapshot.baseId);
    const selected = new Set(topology.bases.filter((base) => base.kind === 'existing').map((base) => base.baseId));
    if (!snapshots.every((snapshot) => selected.has(snapshot.baseId))) fail('UNSELECTED_SNAPSHOT', 'snapshots');
    const tables = snapshots.flatMap((snapshot) => snapshot.tables);
    enforceTotals(tables, 'snapshots');
    unique(tables, (table) => table.id, 'snapshots', 'DUPLICATE_ACTUAL_ID');
    unique(tables.flatMap((table) => table.fields), (field) => field.id, 'snapshots', 'DUPLICATE_ACTUAL_ID');
    return snapshots;
}

function installedBase(base, path) {
    record(base, ['key', 'baseId'], path);
    return { key: key(base.key, path + '.key'), baseId: id(base.baseId, 'base', path + '.baseId') };
}

function installedPack(pack, path) {
    record(pack, ['key', 'revision'], path);
    return { key: key(pack.key, path + '.key'), revision: revision(pack.revision, path + '.revision') };
}

function installedField(field, path) {
    record(field, ['field', 'fieldId', 'contract'], path);
    const contractPath = path + '.contract';
    record(field.contract, ['name', 'type'], contractPath, ['options']);
    return {
        field: key(field.field, path + '.field'), fieldId: id(field.fieldId, 'field', path + '.fieldId'),
        contract: fieldContract(field.contract, contractPath, 'previous'),
    };
}

function installedTable(table, path) {
    record(table, ['pack', 'table', 'base', 'tableId', 'primaryField', 'fields'], path);
    const fieldsPath = path + '.fields';
    const fields = sorted(unique(entries(table.fields, limits.fields, fieldsPath, installedField),
        (entry) => entry.field, fieldsPath, 'DUPLICATE_KEY'), (entry) => entry.field);
    const primaryField = key(table.primaryField, path + '.primaryField');
    if (fields.find((field) => field.field === primaryField)?.contract.type !== 'singleLineText') {
        fail('INVALID_PRIMARY_FIELD', path + '.primaryField');
    }
    return {
        ...targetReference({ pack: table.pack, table: table.table }, path), base: key(table.base, path + '.base'),
        tableId: id(table.tableId, 'table', path + '.tableId'), primaryField, fields,
    };
}

function readPrevious(previous) {
    record(previous, ['version', 'bases', 'packs', 'tables'], 'previous');
    version(previous.version, 'previous');
    const bases = keyed(entries(previous.bases, limits.bases, 'previous.bases', installedBase), 'previous.bases');
    const packs = keyed(entries(previous.packs, limits.packs, 'previous.packs', installedPack), 'previous.packs');
    if (!packs.some((pack) => pack.key === 'core')) fail('CORE_REQUIRED', 'previous.packs');
    const tableIdentity = ({ pack, table }) => tableKey(pack, table);
    const tables = sorted(unique(entries(previous.tables, limits.totalTables, 'previous.tables', installedTable),
        tableIdentity, 'previous.tables', 'DUPLICATE_KEY'), tableIdentity);
    enforceTotals(tables, 'previous.tables');
    unique(bases, (base) => base.baseId, 'previous.bases', 'DUPLICATE_ACTUAL_ID');
    unique(tables, (table) => table.tableId, 'previous.tables', 'DUPLICATE_ACTUAL_ID');
    unique(tables.flatMap((table) => table.fields), (field) => field.fieldId, 'previous.tables', 'DUPLICATE_ACTUAL_ID');
    const baseKeys = new Set(bases.map((base) => base.key));
    const packKeys = new Set(packs.map((pack) => pack.key));
    const byTable = new Map(tables.map((table) => [tableIdentity(table), table]));
    const packBases = new Map();
    const usedBases = new Set();
    for (const table of tables) {
        if (!baseKeys.has(table.base) || !packKeys.has(table.pack) ||
            (packBases.has(table.pack) && packBases.get(table.pack) !== table.base)) {
            fail('INVALID_PREVIOUS_SCOPE', 'previous.tables');
        }
        packBases.set(table.pack, table.base);
        usedBases.add(table.base);
        for (const field of table.fields) {
            if (field.contract.type === 'multipleRecordLinks' &&
                byTable.get(tableIdentity(field.contract.options.target))?.base !== table.base) {
                fail('INVALID_PREVIOUS_LINK_TARGET', 'previous.tables');
            }
        }
    }
    if (packBases.size !== packs.length || usedBases.size !== bases.length) fail('INVALID_PREVIOUS_SCOPE', 'previous');
    return { version: 1, bases, packs, tables };
}

/** Validate a JSON installation request and return canonical semantic ordering. */
export function validateInstallationInput(input) {
    record(input, ['version', 'packs', 'topology', 'snapshots'], 'input', ['previous']);
    version(input.version, 'input');
    const packs = keyed(entries(input.packs, limits.packs, 'packs', declaredPack), 'packs');
    if (!packs.some((pack) => pack.key === 'core')) fail('CORE_REQUIRED', 'packs');
    const topology = readTopology(input.topology, packs);
    validateDeclarations(packs, topology);
    const snapshots = readSnapshots(input.snapshots, topology);
    const result = { version: 1, packs, topology, snapshots };
    if (Object.hasOwn(input, 'previous')) result.previous = readPrevious(input.previous);
    return result;
}
