import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindSchema, buildContract } from '../airtable/schema.mjs';

const inputFields = [
    { key: 'description', name: 'Description', type: 'multilineText' },
    { key: 'priority', name: 'Priority Number', type: 'number' },
    { key: 'approved', name: 'Approved?', type: 'checkbox' },
    { key: 'location', name: 'Location', type: 'singleLineText' },
];
const airtableId = (kind, value) => kind + String(value).padStart(14, '0');

function fixture(start = 1) {
    const contract = buildContract(inputFields);
    const ids = { requests: airtableId('tbl', start), tasks: airtableId('tbl', start + 1) };
    let nextField = start;
    const tables = Object.entries(contract.tables).map(([tableKey, table]) => {
        const logicalFields = Object.entries(table.fields);
        const fields = logicalFields.map(([, field]) => ({
            id: airtableId('fld', nextField++),
            name: field.name,
            type: field.type,
            ...(field.linkedTable && { options: { linkedTableId: ids[field.linkedTable] } }),
        }));
        return {
            id: ids[tableKey],
            name: table.name,
            primaryFieldId: fields[logicalFields.findIndex(([key]) => key === (
                tableKey === 'requests' ? 'typeKey' : 'title'
            ))].id,
            fields,
        };
    });
    const taskLinks = tables[0].fields.find((field) => field.name === 'Tasks');
    const requestLink = tables[1].fields.find((field) => field.name === 'Request');
    taskLinks.options.inverseLinkFieldId = requestLink.id;
    requestLink.options.inverseLinkFieldId = taskLinks.id;
    return {
        tenantId: 'tenant-' + start,
        installationId: 'installation-' + start,
        baseId: airtableId('app', start),
        schema: { tables },
        inputFields: structuredClone(inputFields),
    };
}

function bound(input) {
    const result = bindSchema(input);
    assert.deepEqual(result.issues, []);
    assert.equal(result.ok, true);
    return result.binding;
}

function failure(input, code, path) {
    const result = bindSchema(input);
    assert.equal(result.ok, false);
    assert.equal(result.binding, null);
    assert.deepEqual(result.issues.map(({ code, path }) => [code, path]), [[code, path]]);
    assert.equal(typeof result.issues[0].message, 'string');
}

test('builds the fixed schema contract and only supports the four scalar field types', () => {
    const contract = buildContract(inputFields);
    assert.equal(contract.version, 1);
    assert.deepEqual(contract.tables.requests.fields['input.priority'], {
        name: 'Priority Number', type: 'number', owner: 'customer',
    });
    assert.deepEqual(contract.tables.requests.fields.taskLinks, {
        name: 'Tasks', type: 'multipleRecordLinks', owner: 'managed', linkedTable: 'tasks',
    });
    assert.deepEqual(contract.tables.tasks.fields.requestLink, {
        name: 'Request', type: 'multipleRecordLinks', owner: 'managed', linkedTable: 'requests',
    });
    assert.deepEqual(contract.tables.tasks.fields.title, {
        name: 'Title', type: 'singleLineText', owner: 'customer',
    });
    assert.equal(contract.tables.tasks.fields.notes.owner, 'customer');

    assert.throws(() => buildContract([{ ...inputFields[0], type: 'multipleSelects' }]), /Unsupported request input/);
    assert.throws(() => buildContract(Array(101).fill(inputFields[0])), /no more than 100/);
    assert.throws(() => buildContract([inputFields[0], { ...inputFields[0], name: 'Other' }]), /Duplicate/);
    assert.throws(() => buildContract([inputFields[0], { ...inputFields[0], key: 'other' }]), /Duplicate/);
    for (const name of ['Request Type', 'Tasks']) {
        assert.throws(() => buildContract([{ ...inputFields[0], name }]), /Duplicate/);
    }
    assert.throws(() => buildContract([{ ...inputFields[0], key: '  ' }]), /nonblank string/);
});

test('binds independent bases without sharing IDs, mutating schemas or leaking custom fields', () => {
    const first = fixture();
    const second = fixture(100);
    first.schema.tables[0].fields.push({ id: airtableId('fld', 999), name: 'Color', type: 'singleSelect' });
    first.schema.tables.push({
        id: airtableId('tbl', 999), name: 'Customer Table',
        fields: [{ id: airtableId('fld', 998), name: 'Custom Count', type: 'formula' }],
    });
    const original = structuredClone(first.schema);
    const firstBinding = bound(first);
    const secondBinding = bound(second);
    assert.equal(firstBinding.baseId, first.baseId);
    assert.equal(secondBinding.baseId, second.baseId);
    assert.notEqual(firstBinding.tables.tasks.id, secondBinding.tables.tasks.id);
    assert.notEqual(firstBinding.tables.requests.fields.typeKey, secondBinding.tables.requests.fields.typeKey);
    assert.equal(firstBinding.tables.requests.fields['input.description'], first.schema.tables[0].fields[2].id);
    assert.equal(Object.keys(firstBinding.tables.requests.fields).length, 6);
    assert.deepEqual(first.schema, original);
});

test('ID-only revalidation survives table and field renames', () => {
    const input = fixture();
    const previousBinding = bound(input);
    for (const table of input.schema.tables) {
        table.name += ' renamed';
        for (const field of table.fields) field.name += ' renamed';
    }
    assert.deepEqual(bound({ ...input, previousBinding }), previousBinding);
    failure(input, 'MISSING_NAME', 'tables.requests');
});

test('recreated IDs fail without name fallback', () => {
    const input = fixture();
    const previousBinding = bound(input);
    input.schema.tables[0].fields[2].id = airtableId('fld', 500);
    failure({ ...input, previousBinding }, 'MISSING_BOUND_ID', 'tables.requests.fields.input.description');
    assert.equal(bound(input).tables.requests.fields['input.description'], airtableId('fld', 500));

    const changed = fixture();
    changed.schema.tables[1].id = airtableId('tbl', 500);
    failure({ ...changed, previousBinding }, 'MISSING_BOUND_ID', 'tables.tasks');
});

test('initial names are exact, required and unambiguous', () => {
    const input = fixture();
    input.schema.tables.push({ ...input.schema.tables[0], id: airtableId('tbl', 999), fields: [] });
    failure(input, 'AMBIGUOUS_NAME', 'tables.requests');

    const other = fixture();
    const fields = other.schema.tables[0].fields;
    fields.push({ ...fields[2], id: airtableId('fld', 999) });
    failure(other, 'AMBIGUOUS_NAME', 'tables.requests.fields.input.description');
    fields.pop();
    fields[2].name = 'description';
    failure(other, 'MISSING_NAME', 'tables.requests.fields.input.description');
});

test('revalidates required field types and the specific request link target', () => {
    const input = fixture();
    const previousBinding = bound(input);
    input.schema.tables[0].fields[2].type = 'singleLineText';
    failure({ ...input, previousBinding }, 'TYPE_MISMATCH', 'tables.requests.fields.input.description');

    const wrongTarget = fixture();
    const taskTable = wrongTarget.schema.tables[1];
    taskTable.fields.find(({ name }) => name === 'Request').options.linkedTableId = taskTable.id;
    failure(wrongTarget, 'LINK_TARGET_MISMATCH', 'tables.tasks.fields.requestLink');
});

test('validates both link directions and requires the exact paired inverse IDs', () => {
    const input = fixture();
    const previousBinding = bound(input);
    const [requests, tasks] = input.schema.tables;
    const taskLinks = requests.fields.find(({ name }) => name === 'Tasks');
    const requestLink = tasks.fields.find(({ name }) => name === 'Request');
    taskLinks.options.linkedTableId = requests.id;
    failure({ ...input, previousBinding }, 'LINK_TARGET_MISMATCH', 'tables.requests.fields.taskLinks');
    taskLinks.options.linkedTableId = tasks.id;

    delete taskLinks.options.inverseLinkFieldId;
    failure(input, 'INVERSE_LINK_MISMATCH', 'tables.requests.fields.taskLinks');
    taskLinks.options.inverseLinkFieldId = requestLink.id;
    requestLink.options.inverseLinkFieldId = tasks.primaryFieldId;
    failure({ ...input, previousBinding }, 'INVERSE_LINK_MISMATCH', 'tables.tasks.fields.requestLink');
});

test('requires supported primary fields on both bound tables', () => {
    const input = fixture();
    delete input.schema.tables[0].primaryFieldId;
    failure(input, 'INVALID_ID', 'schema.tables[0].primaryFieldId');

    const other = fixture();
    other.schema.tables[1].primaryFieldId = airtableId('fld', 999);
    failure(other, 'INVALID_PRIMARY_FIELD', 'schema.tables[1].primaryFieldId');
    other.schema.tables[1].fields.push({ id: airtableId('fld', 999), name: 'Count', type: 'number' });
    failure(other, 'INVALID_PRIMARY_FIELD', 'schema.tables[1].primaryFieldId');
});

test('rejects malformed metadata and duplicate IDs', () => {
    const input = fixture();
    failure({ ...input, schema: null }, 'INVALID_SHAPE', 'schema');
    failure({ ...input, schema: { tables: Array(1) } }, 'INVALID_SHAPE', 'schema.tables[0]');
    const first = input.schema.tables[0];
    input.schema.tables.push({ id: first.id, name: 'Another Table', fields: [] });
    failure(input, 'DUPLICATE_ID', 'schema.tables[2].id');
    input.schema.tables.pop();
    const taskField = input.schema.tables[1].fields[0];
    taskField.id = first.fields[0].id;
    failure(input, 'DUPLICATE_ID', 'schema.tables[1].fields[0].id');
    taskField.id = 'wrong';
    failure(input, 'INVALID_ID', 'schema.tables[1].fields[0].id');
});

test('rejects prior scope changes, malformed logical maps and aliasing', () => {
    const input = fixture();
    for (const key of ['tenantId', 'installationId', 'baseId']) {
        const previousBinding = bound(input);
        previousBinding[key] = key === 'baseId' ? airtableId('app', 99) : 'other';
        failure({ ...input, previousBinding }, 'SCOPE_MISMATCH', 'previousBinding.' + key);
    }

    const previousBinding = bound(input);
    failure({ ...input, previousBinding: null }, 'INVALID_SHAPE', 'previousBinding');
    previousBinding.version = 2;
    failure({ ...input, previousBinding }, 'UNSUPPORTED_VERSION', 'previousBinding.version');
    previousBinding.version = 1;
    previousBinding.tables.tasks.id = previousBinding.tables.requests.id;
    failure({ ...input, previousBinding }, 'ALIASED_ID', 'previousBinding.tables.tasks.id');
    previousBinding.tables.tasks.id = input.schema.tables[1].id;

    const { fields } = previousBinding.tables.tasks;
    fields.notes = fields.taskKey;
    failure({ ...input, previousBinding }, 'ALIASED_ID', 'previousBinding.tables.tasks.fields.notes');
    delete fields.notes;
    failure({ ...input, previousBinding }, 'INVALID_SHAPE', 'previousBinding.tables.tasks.fields');
    fields.notes = airtableId('fld', 999);
    fields.extra = airtableId('fld', 998);
    failure({ ...input, previousBinding }, 'INVALID_SHAPE', 'previousBinding.tables.tasks.fields');
});

test('rejects malformed field declarations before binding', () => {
    const input = fixture();
    input.inputFields[0].type = 'formula';
    failure(input, 'UNSUPPORTED_TYPE', 'inputFields[0].type');
    delete input.inputFields;
    failure(input, 'INVALID_SHAPE', 'inputFields');
});

test('fingerprints the pack contract independent of declaration order', () => {
    const input = fixture();
    const previousBinding = bound(input);
    assert.match(previousBinding.contractFingerprint, /^[0-9a-f]{64}$/);
    const reordered = input.inputFields.toReversed().map(({ key, name, type }) => ({ type, name, key }));
    assert.deepEqual(bound({ ...input, inputFields: reordered, previousBinding }), previousBinding);
    assert.equal(bound(fixture(100)).contractFingerprint, previousBinding.contractFingerprint);

    previousBinding.contractFingerprint = 'bad';
    failure({ ...input, previousBinding }, 'INVALID_VALUE', 'previousBinding.contractFingerprint');
});

test('requires rebinding after a pack field name or type changes', () => {
    const input = fixture();
    const previousBinding = bound(input);
    const previousLocation = previousBinding.tables.requests.fields['input.location'];
    const newRoomId = airtableId('fld', 998);
    input.schema.tables[0].fields.push({ id: newRoomId, name: 'New Room', type: 'singleLineText' });
    const location = input.inputFields.find(({ key }) => key === 'location');
    location.name = 'New Room';
    failure({ ...input, previousBinding }, 'CONTRACT_CHANGED', 'previousBinding.contractFingerprint');
    const newBinding = bound(input);
    assert.equal(newBinding.tables.requests.fields['input.location'], newRoomId);
    assert.notEqual(newBinding.tables.requests.fields['input.location'], previousLocation);
    assert.notEqual(newBinding.contractFingerprint, previousBinding.contractFingerprint);

    location.name = 'Location';
    location.type = 'multilineText';
    failure({ ...input, previousBinding }, 'CONTRACT_CHANGED', 'previousBinding.contractFingerprint');
});

test('requires exactly 17 characters for bound Airtable IDs', () => {
    const input = fixture();
    failure({ ...input, baseId: input.baseId + '\n' }, 'INVALID_ID', 'baseId');

    const requests = input.schema.tables[0];
    const tableId = requests.id;
    requests.id += '\n';
    failure(input, 'INVALID_ID', 'schema.tables[0].id');
    requests.id = tableId;

    const field = requests.fields[0];
    const fieldId = field.id;
    field.id += '\n';
    failure(input, 'INVALID_ID', 'schema.tables[0].fields[0].id');
    field.id = fieldId;

    const previousBinding = bound(input);
    previousBinding.tables.requests.id += '\n';
    failure({ ...input, previousBinding }, 'INVALID_ID', 'previousBinding.tables.requests.id');
    previousBinding.tables.requests.id = tableId;
    previousBinding.tables.requests.fields.typeKey += '\n';
    failure({ ...input, previousBinding }, 'INVALID_ID', 'previousBinding.tables.requests.fields.typeKey');
});
