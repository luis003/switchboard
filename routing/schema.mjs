const taskTypes = Object.freeze({
    title: 'singleLineText',
    taskKey: 'multilineText',
    requestId: 'singleLineText',
    teamKey: 'singleLineText',
    status: 'singleLineText',
});
const requestTypes = Object.freeze({ routingStatus: 'singleLineText' });
const names = {
    title: 'Title',
    taskKey: 'SB Task Key',
    requestId: 'SB Request ID',
    teamKey: 'SB Team Key',
    status: 'SB Status',
    routingStatus: 'SB Routing Status',
};
const ids = {
    base: /^app[A-Za-z0-9]{14}$/,
    table: /^tbl[A-Za-z0-9]{14}$/,
    field: /^fld[A-Za-z0-9]{14}$/,
    view: /^viw[A-Za-z0-9]{14}$/,
    record: /^rec[A-Za-z0-9]{14}$/,
};
const teamKey = /^[a-z][A-Za-z0-9-]{0,63}$/;

export class RoutingError extends Error {
    constructor(code) { super(code); this.name = 'RoutingError'; this.code = code; }
}

export function fail(code) { throw new RoutingError(code); }

export function isId(value, kind) {
    return typeof value === 'string' && value.length === 17 && ids[kind].test(value);
}

function hasKeys(value, keys) {
    return value !== null && typeof value === 'object' &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
        Reflect.ownKeys(value).length === keys.length && keys.every((key) => {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            return descriptor && Object.hasOwn(descriptor, 'value');
        });
}

function tableIsValid(table, types) {
    const keys = Object.keys(types);
    return hasKeys(table, ['tableId', 'fields']) && isId(table.tableId, 'table') &&
        hasKeys(table.fields, keys) && keys.every((key) => isId(table.fields[key], 'field')) &&
        new Set(Object.values(table.fields)).size === keys.length;
}

export function validateBinding(binding) {
    if (!hasKeys(binding, ['version', 'central', 'routes']) || binding.version !== 1 ||
        !hasKeys(binding.central, ['baseId', 'requests', 'tasks']) ||
        !isId(binding.central.baseId, 'base') || !tableIsValid(binding.central.requests, requestTypes) ||
        !tableIsValid(binding.central.tasks, taskTypes) || !Array.isArray(binding.routes) ||
        Object.getPrototypeOf(binding.routes) !== Array.prototype || binding.routes.length < 1 ||
        binding.routes.length > 15 || Reflect.ownKeys(binding.routes).length !== binding.routes.length + 1) {
        fail('INVALID_ROUTING_BINDING');
    }
    const { central } = binding;
    const tables = new Set([central.requests.tableId, central.tasks.tableId]);
    if (tables.size !== 2) fail('INVALID_ROUTING_BINDING');
    const teams = new Set();
    const views = new Set();
    for (let index = 0; index < binding.routes.length; index++) {
        const entry = Object.getOwnPropertyDescriptor(binding.routes, index);
        if (!entry || !Object.hasOwn(entry, 'value')) fail('INVALID_ROUTING_BINDING');
        const route = entry.value;
        if (!hasKeys(route, ['teamKey', 'sourceViewId', 'baseId', 'tableId', 'fields'])) fail('INVALID_ROUTING_BINDING');
        const { teamKey: key, sourceViewId, baseId, tableId, fields } = route;
        if (typeof key !== 'string' || !teamKey.test(key) || key !== key.trim() ||
            !isId(sourceViewId, 'view') || !isId(baseId, 'base') || !tableIsValid({ tableId, fields }, taskTypes) ||
            teams.has(key) || views.has(sourceViewId) || tables.has(tableId)) fail('INVALID_ROUTING_BINDING');
        teams.add(key);
        views.add(sourceViewId);
        tables.add(tableId);
    }
    return binding;
}

export async function validateMetadata(binding, client) {
    const { central, routes } = binding;
    const schemas = new Map();
    for (const baseId of new Set([central.baseId, ...routes.map((route) => route.baseId)])) {
        const { tables } = await client.getSchema(baseId);
        if (!Array.isArray(tables)) fail('ROUTING_SCHEMA_MISMATCH');
        schemas.set(baseId, tables);
    }
    function check(baseId, table, types) {
        const matches = schemas.get(baseId).filter((entry) => entry?.id === table.tableId);
        if (matches.length !== 1 || !Array.isArray(matches[0].fields)) fail('ROUTING_SCHEMA_MISMATCH');
        const [metadata] = matches;
        for (const [key, type] of Object.entries(types)) {
            const fields = metadata.fields.filter((entry) => entry?.id === table.fields[key]);
            if (fields.length !== 1 || fields[0].type !== type) fail('ROUTING_SCHEMA_MISMATCH');
        }
        return metadata;
    }
    check(central.baseId, central.requests, requestTypes);
    const tasks = check(central.baseId, central.tasks, taskTypes);
    for (const route of routes) {
        const matches = Array.isArray(tasks.views) ? tasks.views.filter((entry) => entry?.id === route.sourceViewId) : [];
        if (matches.length !== 1) {
            fail('SOURCE_VIEW_NOT_IN_TASKS_TABLE');
        }
        if (matches[0].type !== 'grid') fail('SOURCE_VIEW_NOT_GRID');
        check(route.baseId, route, taskTypes);
    }
}

function addFields(table, types) {
    const missing = [];
    for (const [key, type] of Object.entries(types)) {
        const existing = table.fields.find((field) => field.key === key);
        if (existing) {
            if (existing.type !== type) fail('ROUTING_SCHEMA_CONFLICT');
        } else {
            missing.push({ key, name: names[key], type });
        }
    }
    table.fields.push(...missing);
    return missing.length > 0;
}

/** Add the record-routing fields to an installer input and advance changed pack revisions. */
export function withRoutingSchema(installationInput) {
    const input = structuredClone(installationInput);
    const core = input.packs.find(({ key }) => key === 'core');
    const requests = core?.tables.find(({ key }) => key === 'requests');
    if (!requests) fail('ROUTING_SCHEMA_CONFLICT');
    let coreChanged = addFields(requests, requestTypes);
    let tasks = core.tables.find(({ key }) => key === 'tasks');
    if (!tasks) {
        tasks = { key: 'tasks', name: 'Tasks', primaryField: 'title', fields: [] };
        core.tables.push(tasks);
    }
    coreChanged = addFields(tasks, taskTypes) || coreChanged;
    if (coreChanged) core.revision++;
    for (const pack of input.packs) {
        if (pack === core) continue;
        const work = pack.tables.find(({ key }) => key === 'work');
        if (work && addFields(work, taskTypes)) pack.revision++;
    }
    return input;
}

/** Resolve installed table and field IDs and bind views created in the central Tasks table. */
export function routingBindingFromManifest(manifest, sourceViews) {
    function table(pack, table, types) {
        const entry = manifest.tables.find((row) => row.pack === pack && row.table === table);
        const baseId = manifest.bases.find(({ key }) => key === entry?.base)?.baseId;
        if (!entry || !baseId) fail('ROUTING_MANIFEST_MISSING_TABLE');
        const fields = Object.fromEntries(Object.keys(types).map((key) => [
            key, entry.fields.find(({ field }) => field === key)?.fieldId,
        ]));
        return { baseId, tableId: entry.tableId, fields };
    }
    const { baseId, ...requests } = table('core', 'requests', requestTypes);
    const { baseId: tasksBase, ...tasks } = table('core', 'tasks', taskTypes);
    if (baseId !== tasksBase) fail('ROUTING_SCHEMA_CONFLICT');
    const routes = Object.entries(sourceViews).map(([teamKey, sourceViewId]) => ({
        teamKey, sourceViewId, ...table(teamKey, 'work', taskTypes),
    }));
    return validateBinding({ version: 1, central: { baseId, requests, tasks }, routes });
}
