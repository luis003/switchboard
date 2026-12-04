import { equipmentRequest } from '../examples.mjs';
import { bindSchema } from './schema.mjs';
import { packScope, previewRequest, validatePack } from './preview.mjs';

export const equipmentPackUrl = new URL('../packs/equipment-service.json', import.meta.url);

const requestTaskFields = ['taskKey', 'requestId', 'requestLink', 'laneKey', 'templateKey', 'teamKey'];

export function createEquipmentFixture(pack, variant = 'A') {
    if (variant !== 'A' && variant !== 'B') throw new Error('INVALID_FIXTURE_VARIANT');
    const id = (prefix, index) => `${prefix}${variant}${String(index).padStart(13, '0')}`;
    const baseId = id('app', 1);
    const recordId = id('rec', 1);
    const { contract } = validatePack(pack);
    let nextField = 1;
    const tables = Object.entries(contract.tables).map(([tableKey, table], index) => {
        const fields = Object.values(table.fields).map((field) => ({
            id: id('fld', nextField++),
            name: field.name,
            type: field.type,
        }));
        return {
            id: id('tbl', index + 1),
            name: table.name,
            primaryFieldId: fields.find(({ name }) => name === (tableKey === 'tasks' ? 'Title' : 'Request Type')).id,
            fields,
        };
    });
    const [requestsTable, tasksTable] = tables;
    const tasksLink = requestsTable.fields.find(({ name }) => name === 'Tasks');
    const requestLink = tasksTable.fields.find(({ name }) => name === 'Request');
    tasksLink.options = { linkedTableId: tasksTable.id, inverseLinkFieldId: requestLink.id };
    requestLink.options = { linkedTableId: requestsTable.id, inverseLinkFieldId: tasksLink.id };
    const schema = { tables };
    const options = { inputFields: pack.inputFields, baseId, ...packScope(pack) };
    const initial = bindSchema({ ...options, schema });
    if (!initial.ok) throw new Error('INVALID_FIXTURE_SCHEMA');
    const { binding } = initial;
    const { requests, tasks } = binding.tables;
    const request = { id: recordId, fields: { [requests.fields.typeKey]: equipmentRequest.typeKey } };
    for (const [key, value] of Object.entries(equipmentRequest.fields)) {
        // Airtable omits unchecked checkbox cells.
        if (value !== false) request.fields[requests.fields[`input.${key}`]] = value;
    }
    const taskRecords = [];
    const keyPrefix = JSON.stringify([pack.config.tenantId, pack.config.installationId, recordId]).replace(/\]$/, ',');
    const taskQuery = `OR({${tasks.fields.requestId}} = "${recordId}", FIND(${JSON.stringify(keyPrefix)}, {${tasks.fields.taskKey}}) = 1)`;

    const reader = {
        baseId,
        async getSchema() { return structuredClone(schema); },
        async listRecords({ tableId, fieldIds, filterByFormula, maxRecords }) {
            const isRequest = tableId === requests.id;
            if (!isRequest && tableId !== tasks.id) throw new Error('INVALID_FIXTURE_TABLE');
            const expectedFields = isRequest ? Object.values(requests.fields) :
                requestTaskFields.map((field) => tasks.fields[field]);
            const expectedFormula = isRequest ? `RECORD_ID() = "${recordId}"` : taskQuery;
            const rows = isRequest ? [request] : taskRecords.filter(({ fields }) =>
                fields[tasks.fields.requestId] === recordId || fields[tasks.fields.taskKey]?.startsWith(keyPrefix));
            if (filterByFormula !== expectedFormula || maxRecords !== (isRequest ? 1 : 1000) ||
                rows.length > maxRecords || fieldIds.length !== expectedFields.length ||
                new Set(fieldIds).size !== fieldIds.length || !fieldIds.every((field) => expectedFields.includes(field))) {
                throw new Error('INVALID_FIXTURE_QUERY');
            }
            return rows.map((row) => ({
                id: row.id,
                fields: Object.fromEntries(fieldIds.filter((field) => Object.hasOwn(row.fields, field))
                    .map((field) => [field, structuredClone(row.fields[field])])),
            }));
        },
    };
    return {
        reader, schema, binding, recordId, request, taskRecords,
        addProposedTasks(creates) {
            for (const { fields } of creates) {
                const taskId = id('rec', taskRecords.length + 2);
                taskRecords.push({ id: taskId, fields: structuredClone(fields) });
                (request.fields[requests.fields.taskLinks] ??= []).push(taskId);
            }
        },
        checkSchema() { return bindSchema({ ...options, schema, previousBinding: binding }); },
    };
}

export async function runEquipmentDemo(pack) {
    const fixture = createEquipmentFixture(pack);
    const { reader, binding, recordId, schema } = fixture;
    const params = { reader, pack, binding, recordId };
    const initial = await previewRequest(params);

    fixture.addProposedTasks(initial.creates);
    const breakerId = binding.tables.requests.fields['input.breakerLabel'];
    fixture.request.fields[breakerId] = 'Sample A1';
    const breaker = schema.tables[0].fields.find(({ id }) => id === breakerId);
    breaker.name = 'Updated Breaker Label';
    const renamedField = fixture.checkSchema();
    const recheck = await previewRequest(params);

    breaker.id = 'fldA9999999999999';
    const replacedField = fixture.checkSchema();

    const copyPack = structuredClone(pack);
    copyPack.config.installationId = 'facilities-copy';
    const copy = createEquipmentFixture(copyPack, 'B');
    const copiedBase = await previewRequest({ reader: copy.reader, pack: copyPack, binding: copy.binding, recordId: copy.recordId });

    return { mode: 'synthetic-demo', initial, recheck, renamedField, replacedField, copiedBase };
}
