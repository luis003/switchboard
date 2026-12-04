const MAX_KEY_LENGTH = 128;
const MAX_FIELD_LENGTH = 4096;
const MAX_FIELDS = 100;
const MAX_TYPES = 25;
const MAX_LANES = 25;
const MAX_TEMPLATES = 10;
const MAX_EXISTING_KEYS = 1000;

function invalid(path, rule) {
    throw new TypeError(`${path}: ${rule}`);
}

function record(value, path) {
    if (value === null || typeof value !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        invalid(path, 'expected an object');
    }
}

function shape(value, properties, path) {
    record(value, path);
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== properties.length ||
        properties.some((property) => !Object.hasOwn(value, property))) {
        invalid(path, `expected exactly these properties: ${properties.join(', ')}`);
    }
}

function key(value, path) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_KEY_LENGTH ||
        value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
        invalid(path, `expected a nonblank key of up to ${MAX_KEY_LENGTH} characters without control characters`);
    }
}

function items(value, maximum, path) {
    if (!Array.isArray(value) || value.length > maximum) {
        invalid(path, `expected an array of at most ${maximum} items`);
    }
    // Array iteration that skips holes could bypass a validator.
    return Array.from(value);
}

function unique(value, seen, path) {
    if (seen.has(value)) invalid(path, 'duplicate key');
    seen.add(value);
}

function scalar(value, path) {
    if (typeof value === 'boolean' || Number.isFinite(value)) return;
    if (typeof value === 'string' && value.length <= MAX_FIELD_LENGTH) return;
    invalid(path, `expected a boolean, finite number, or string of at most ${MAX_FIELD_LENGTH} characters`);
}

function validatePredicate(predicate, path) {
    record(predicate, path);
    switch (predicate.op) {
        case 'present':
            shape(predicate, ['field', 'op'], path);
            break;
        case 'equals':
        case 'notEquals':
            shape(predicate, ['field', 'op', 'value'], path);
            scalar(predicate.value, `${path}.value`);
            if (typeof predicate.value === 'string' && predicate.value.trim() === '') {
                invalid(`${path}.value`, 'comparison value cannot be blank');
            }
            break;
        default:
            invalid(`${path}.op`, 'unsupported predicate');
    }
    key(predicate.field, `${path}.field`);
}

function validateLane(lane, laneKeys, path) {
    shape(lane, ['key', 'enabled', 'teamKey', 'match', 'requiredFields', 'taskTemplates'], path);
    key(lane.key, `${path}.key`);
    unique(lane.key, laneKeys, `${path}.key`);
    if (typeof lane.enabled !== 'boolean') invalid(`${path}.enabled`, 'expected a boolean');
    key(lane.teamKey, `${path}.teamKey`);

    items(lane.match, MAX_FIELDS, `${path}.match`).forEach((predicate, index) => {
        validatePredicate(predicate, `${path}.match[${index}]`);
    });
    const required = new Set();
    items(lane.requiredFields, MAX_FIELDS, `${path}.requiredFields`).forEach((field, index) => {
        const fieldPath = `${path}.requiredFields[${index}]`;
        key(field, fieldPath);
        unique(field, required, fieldPath);
    });
    const templates = items(lane.taskTemplates, MAX_TEMPLATES, `${path}.taskTemplates`);
    if (templates.length === 0) invalid(`${path}.taskTemplates`, 'expected at least one task template');
    const templateKeys = new Set();
    templates.forEach((template, index) => {
        const templatePath = `${path}.taskTemplates[${index}]`;
        key(template, templatePath);
        unique(template, templateKeys, templatePath);
    });
}

export function validateConfig(config) {
    shape(config, ['version', 'revision', 'tenantId', 'installationId', 'requestTypes'], 'config');
    if (config.version !== 1) invalid('config.version', 'unsupported version');
    for (const property of ['revision', 'tenantId', 'installationId']) {
        key(config[property], `config.${property}`);
    }

    const types = new Map();
    const laneKeys = new Set();
    items(config.requestTypes, MAX_TYPES, 'config.requestTypes').forEach((type, index) => {
        const path = `config.requestTypes[${index}]`;
        shape(type, ['key', 'lanes'], path);
        key(type.key, `${path}.key`);
        if (types.has(type.key)) invalid(`${path}.key`, 'duplicate key');
        items(type.lanes, MAX_LANES, `${path}.lanes`).forEach((lane, laneIndex) => {
            validateLane(lane, laneKeys, `${path}.lanes[${laneIndex}]`);
        });
        types.set(type.key, type);
    });
    return types;
}

export function validateRequest(request, config, types) {
    shape(request, ['tenantId', 'installationId', 'requestId', 'typeKey', 'fields'], 'request');
    for (const property of ['tenantId', 'installationId', 'requestId', 'typeKey']) {
        key(request[property], `request.${property}`);
    }
    record(request.fields, 'request.fields');
    const fields = Reflect.ownKeys(request.fields);
    if (fields.length > MAX_FIELDS) invalid('request.fields', `expected at most ${MAX_FIELDS} fields`);
    fields.forEach((field, index) => {
        key(field, `request.fields key [${index}]`);
        scalar(request.fields[field], `request.fields[${JSON.stringify(field)}]`);
    });

    if (config.tenantId !== request.tenantId || config.installationId !== request.installationId) {
        invalid('request', 'tenant and installation must match the config');
    }
    const type = types.get(request.typeKey);
    if (!type) invalid('request.typeKey', 'unknown request type');
    return type;
}

function validateExistingKeys(value, scope) {
    const maximumKeyLength = 5 * (6 * MAX_KEY_LENGTH + 3) + 2;
    const seen = new Set();
    items(value, MAX_EXISTING_KEYS, 'existingTaskKeys').forEach((taskKey, index) => {
        const path = `existingTaskKeys[${index}]`;
        if (typeof taskKey !== 'string' || taskKey.length > maximumKeyLength) {
            invalid(path, 'expected a canonical task key');
        }
        let tuple;
        try {
            tuple = JSON.parse(taskKey);
        } catch {
            invalid(path, 'expected a canonical task key');
        }
        if (!Array.isArray(tuple) || tuple.length !== 5 || JSON.stringify(tuple) !== taskKey) {
            invalid(path, 'expected a canonical task key');
        }
        tuple.forEach((part, partIndex) => key(part, `${path}[${partIndex}]`));
        if (scope.some((part, partIndex) => tuple[partIndex] !== part)) {
            invalid(path, 'task key belongs to a different tenant, installation, or request');
        }
        seen.add(taskKey);
    });
    return seen;
}

function present(fields, field) {
    if (!Object.hasOwn(fields, field)) return false;
    const value = fields[field];
    return typeof value !== 'string' || value.trim().length > 0;
}

function matches(fields, predicate) {
    if (!present(fields, predicate.field)) return false;
    if (predicate.op === 'present') return true;
    const sameValue = fields[predicate.field] === predicate.value;
    return predicate.op === 'equals' ? sameValue : !sameValue;
}

/** Plan task creations from a validated snapshot. This function performs no writes. */
export function planIntake(config, request, existingTaskKeys = []) {
    const types = validateConfig(config);
    const type = validateRequest(request, config, types);

    const scope = [request.tenantId, request.installationId, request.requestId];
    const existing = validateExistingKeys(existingTaskKeys, scope);
    const tasks = [];
    const lanes = type.lanes.map((lane) => {
        const identity = { laneKey: lane.key, teamKey: lane.teamKey };
        if (!lane.enabled) return { ...identity, status: 'disabled' };

        const unmatched = lane.match
            .filter((predicate) => !matches(request.fields, predicate))
            .map(({ field, op }) => ({ field, op }));
        if (unmatched.length) return { ...identity, status: 'unmatched', unmatched };

        const missingFields = lane.requiredFields.filter((field) => !present(request.fields, field));
        if (missingFields.length) return { ...identity, status: 'blocked', missingFields };

        const plannedTaskKeys = [];
        const matchedExistingKeys = [];
        for (const templateKey of lane.taskTemplates) {
            const taskKey = JSON.stringify([...scope, lane.key, templateKey]);
            if (existing.has(taskKey)) {
                matchedExistingKeys.push(taskKey);
                continue;
            }
            plannedTaskKeys.push(taskKey);
            tasks.push({ taskKey, ...identity, templateKey });
        }
        return { ...identity, status: 'ready', plannedTaskKeys, existingTaskKeys: matchedExistingKeys };
    });

    return {
        tenantId: request.tenantId,
        installationId: request.installationId,
        requestId: request.requestId,
        typeKey: request.typeKey,
        configRevision: config.revision,
        lanes,
        tasks,
    };
}
