import { planIntake, validateConfig, validateRequest } from '../planner.mjs';
import { bindSchema, buildContract } from './schema.mjs';

const BASE_ID = /^app[A-Za-z0-9]{14}$/;
const RECORD_ID = /^rec[A-Za-z0-9]{14}$/;
const MAX_TASKS = 1000;
const PLANNER_KEY = /^[^\u0000-\u001f\u007f]{1,128}$/;
const EXISTING_FIELDS = ['taskKey', 'requestId', 'requestLink', 'laneKey', 'templateKey', 'teamKey'];

export class PreviewError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

function isObject(value) {
    return value !== null && typeof value === 'object' &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function validatePack(pack) {
    if (!isObject(pack) || Reflect.ownKeys(pack).length !== 4 ||
        !['version', 'name', 'inputFields', 'config'].every((key) => Object.hasOwn(pack, key)) ||
        pack.version !== 1 || typeof pack.name !== 'string' || !pack.name.trim() || pack.name.length > 128) {
        throw new PreviewError('INVALID_PACK');
    }

    const { config, inputFields } = pack;
    let contract;
    let requestTypes;
    try {
        contract = buildContract(inputFields);
        requestTypes = validateConfig(config);
    } catch {
        throw new PreviewError('INVALID_PACK');
    }
    if (requestTypes.size === 0) throw new PreviewError('INVALID_PACK');

    const inputTypes = new Map(inputFields.map(({ key, type }) => [key, type]));
    for (const { lanes } of config.requestTypes) {
        for (const { match, requiredFields } of lanes) {
            if (match.some(({ field }) => !inputTypes.has(field)) ||
                requiredFields.some((field) => !inputTypes.has(field))) {
                throw new PreviewError('UNMAPPED_INPUT');
            }
            for (const { field, op, value } of match) {
                if (op !== 'present' && !validCell(inputTypes.get(field), value)) {
                    throw new PreviewError('PREDICATE_TYPE_MISMATCH');
                }
            }
        }
    }
    return { contract, requestTypes };
}

export function validateBindingScope(binding, config, baseId) {
    if (!isObject(binding) || binding.version !== 1 || typeof baseId !== 'string' || baseId.length !== 17 ||
        !BASE_ID.test(baseId) || binding.baseId !== baseId ||
        binding.tenantId !== config.tenantId || binding.installationId !== config.installationId) {
        throw new PreviewError('INVALID_BINDING_SCOPE');
    }
}

function isRecordId(value) {
    return typeof value === 'string' && value.length === 17 && RECORD_ID.test(value);
}

function recordFields(record, fieldIds, code) {
    if (!isObject(record) || !isRecordId(record.id) ||
        !isObject(record.fields) || Reflect.ownKeys(record.fields).some((fieldId) => !fieldIds.includes(fieldId))) {
        throw new PreviewError(code);
    }
    return record.fields;
}

function validCell(type, value) {
    if (type === 'checkbox') return typeof value === 'boolean';
    if (type === 'number') return Number.isFinite(value);
    return typeof value === 'string';
}

/** Normalize JSON request fields against the input declarations of a validated pack. */
export function normalizeInputFields(inputFields, fields) {
    if (!isObject(fields)) throw new PreviewError('INVALID_REQUEST');

    const inputTypes = new Map(inputFields.map(({ key, type }) => [key, type]));
    const normalized = Object.create(null);
    for (const key of Reflect.ownKeys(fields)) {
        const property = Object.getOwnPropertyDescriptor(fields, key);
        if (!inputTypes.has(key) || !property?.enumerable || !Object.hasOwn(property, 'value') ||
            !validCell(inputTypes.get(key), property.value)) {
            throw new PreviewError('INVALID_REQUEST');
        }
        normalized[key] = property.value;
    }
    for (const { key, type } of inputFields) {
        if (type === 'checkbox' && !Object.hasOwn(normalized, key)) normalized[key] = false;
    }
    return normalized;
}

function readTaskLinks(cells, fieldId) {
    const linkedIds = new Set();
    if (!Object.hasOwn(cells, fieldId)) return linkedIds;
    const ids = cells[fieldId];
    if (!Array.isArray(ids) || ids.length > MAX_TASKS) throw new PreviewError('INVALID_TASK_SNAPSHOT');
    for (const id of ids) {
        if (!isRecordId(id) || linkedIds.has(id)) throw new PreviewError('INVALID_TASK_SNAPSHOT');
        linkedIds.add(id);
    }
    return linkedIds;
}

function projectRequest(record, fieldIds, schemaFields, pack, recordId) {
    const cells = recordFields(record, fieldIds, 'INVALID_REQUEST');
    if (record.id !== recordId) throw new PreviewError('INVALID_REQUEST');

    const projected = Object.create(null);
    for (const { key } of pack.inputFields) {
        const descriptor = Object.getOwnPropertyDescriptor(cells, schemaFields['input.' + key]);
        if (descriptor) Object.defineProperty(projected, key, descriptor);
    }
    const fields = normalizeInputFields(pack.inputFields, projected);
    const request = { ...packScope(pack), requestId: recordId, typeKey: cells[schemaFields.typeKey], fields };
    return { request, linkedIds: readTaskLinks(cells, schemaFields.taskLinks) };
}

function existingTaskKeys(records, linkedIds, fieldIds, request) {
    if (!Array.isArray(records) || records.length !== linkedIds.size) {
        throw new PreviewError('INVALID_TASK_SNAPSHOT');
    }
    const recordIds = new Set(records.map((record) => record?.id));
    if (recordIds.size !== records.length || [...recordIds].some((id) => !linkedIds.has(id))) {
        throw new PreviewError('INVALID_TASK_SNAPSHOT');
    }
    const keys = new Set();
    for (const record of records) {
        const cells = recordFields(record, fieldIds, 'INVALID_TASK_SNAPSHOT');
        const [taskKey, requestId, requestLink, laneKey, templateKey, teamKey] =
            fieldIds.map((fieldId) => cells[fieldId]);
        if (keys.has(taskKey) || requestId !== request.requestId ||
            !Array.isArray(requestLink) || requestLink.length !== 1 || requestLink[0] !== request.requestId ||
            ![laneKey, templateKey, teamKey].every((value) =>
                typeof value === 'string' && value === value.trim() && PLANNER_KEY.test(value)) ||
            taskKey !== JSON.stringify([request.tenantId, request.installationId, requestId, laneKey, templateKey])) {
            throw new PreviewError('INVALID_TASK_SNAPSHOT');
        }
        keys.add(taskKey);
    }
    return [...keys];
}

export async function previewRequest({ reader, pack, binding, recordId }) {
    const { requestTypes } = validatePack(pack);
    validateBindingScope(binding, pack.config, reader.baseId);
    if (!isRecordId(recordId)) throw new PreviewError('INVALID_RECORD_ID');

    const schema = await reader.getSchema();
    const bound = bindSchema({
        schema, inputFields: pack.inputFields, ...packScope(pack), baseId: binding.baseId, previousBinding: binding,
    });
    if (!bound.ok) throw new PreviewError('SCHEMA_INCOMPATIBLE');
    const { requests, tasks } = bound.binding.tables;

    const requestFieldIds = [requests.fields.typeKey, requests.fields.taskLinks,
        ...pack.inputFields.map(({ key }) => requests.fields[`input.${key}`])];
    const rows = await reader.listRecords({
        tableId: requests.id,
        fieldIds: requestFieldIds,
        filterByFormula: `RECORD_ID() = "${recordId}"`,
        maxRecords: 1,
    });
    if (!Array.isArray(rows) || rows.length !== 1) throw new PreviewError('REQUEST_NOT_FOUND');
    const { request, linkedIds } = projectRequest(rows[0], requestFieldIds, requests.fields, pack, recordId);
    try {
        validateRequest(request, pack.config, requestTypes);
    } catch {
        throw new PreviewError('INVALID_REQUEST');
    }

    const taskFieldIds = EXISTING_FIELDS.map((key) => tasks.fields[key]);
    const prefix = `${JSON.stringify([request.tenantId, request.installationId, recordId]).slice(0, -1)},`;
    const requestIdMatches = `{${tasks.fields.requestId}} = ${JSON.stringify(recordId)}`;
    const taskKeyStartsWithPrefix = `FIND(${JSON.stringify(prefix)}, {${tasks.fields.taskKey}}) = 1`;
    const existing = await reader.listRecords({
        tableId: tasks.id,
        fieldIds: taskFieldIds,
        filterByFormula: `OR(${requestIdMatches}, ${taskKeyStartsWithPrefix})`,
        maxRecords: MAX_TASKS,
    });
    const keys = existingTaskKeys(existing, linkedIds, taskFieldIds, request);
    const plan = planIntake(pack.config, request, keys);
    const creates = plan.tasks.map(({ taskKey, laneKey, templateKey, teamKey }) => ({
        tableId: tasks.id,
        fields: {
            [tasks.fields.taskKey]: taskKey,
            [tasks.fields.requestId]: recordId,
            [tasks.fields.requestLink]: [recordId],
            [tasks.fields.laneKey]: laneKey,
            [tasks.fields.templateKey]: templateKey,
            [tasks.fields.teamKey]: teamKey,
            [tasks.fields.configRevision]: plan.configRevision,
            [tasks.fields.title]: templateKey,
        },
    }));
    return { mode: 'read-only-preview', plan, creates };
}

export function packScope({ config: { tenantId, installationId } }) {
    return { tenantId, installationId };
}
