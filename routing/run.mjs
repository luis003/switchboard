import { planIntake } from '../planner.mjs';
import { fail, isId, validateBinding, validateMetadata } from './schema.mjs';
import { withRoutingState } from './state.mjs';

const statuses = new Set(['queued', 'active', 'blocked', 'done']);
const requestStatuses = new Set(['queued', 'active', 'blocked', 'complete']);

function taskInventory(rows, table, expected, requestId) {
    const inventory = new Map();
    const recordIds = new Set();
    const fields = table.fields;
    for (const { id, fields: cells } of rows) {
        if (!isId(id, 'record') || recordIds.has(id)) fail('INVALID_TASK_RECORD');
        recordIds.add(id);
        const key = cells[fields.taskKey];
        const team = cells[fields.teamKey];
        const title = cells[fields.title];
        const status = cells[fields.status];
        if (cells[fields.requestId] !== requestId || typeof key !== 'string' || !expected.has(key)) {
            fail('UNEXPECTED_TASK_IDENTITY');
        }
        if (team !== expected.get(key).teamKey || (table.teamKey !== undefined && team !== table.teamKey)) {
            fail('TASK_TEAM_MISMATCH');
        }
        if (inventory.has(key)) fail('DUPLICATE_TASK_KEY');
        if (table.teamKey === undefined && (typeof title !== 'string' || !title.trim())) fail('INVALID_TASK_RECORD');
        if (!statuses.has(status)) fail('INVALID_TASK_STATUS');
        inventory.set(key, { id, title, status });
    }
    return inventory;
}

function scopedRecords(client, table, scope, viewId) {
    const { baseId, tableId, fields } = table;
    const request = JSON.stringify(scope[2]);
    const prefix = JSON.stringify(scope).slice(0, -1) + ',';
    const filterByFormula = `OR({${fields.requestId}} = ${request}, FIND(${JSON.stringify(prefix)}, {${fields.taskKey}}) = 1)`;
    const projection = table.teamKey === undefined ? fields : {
        taskKey: fields.taskKey, requestId: fields.requestId, teamKey: fields.teamKey, status: fields.status,
    };
    return client.listRecords(baseId, {
        tableId, fieldIds: Object.values(projection), filterByFormula,
        ...(viewId === undefined ? {} : { viewId }),
    });
}

function writeTask(state, client, table, key, task, requestId, title) {
    const { baseId, tableId, fields } = table;
    const cells = {
        [fields.title]: title, [fields.taskKey]: key, [fields.requestId]: requestId,
        [fields.teamKey]: task.teamKey, [fields.status]: 'queued',
    };
    return state.write({ baseId, tableId, fields: cells }, 'create-task',
        () => client.createRecord(baseId, tableId, cells));
}

function patchStatus(state, client, { baseId, tableId }, recordId, fieldId, status) {
    const fields = { [fieldId]: status };
    return state.write({ baseId, tableId, recordId, fields }, 'update-status',
        () => client.updateRecord(baseId, tableId, recordId, fields));
}

function aggregate(statuses, lanes) {
    if (statuses.includes('blocked') || lanes.some(({ status }) => status === 'blocked')) return 'blocked';
    if (statuses.every((status) => status === 'done')) return 'complete';
    if (statuses.every((status) => status === 'queued')) return 'queued';
    return 'active';
}

/** Reconcile one explicit request snapshot, its central Tasks and its team work records. */
export async function runRouting({ binding, config, request }, { client, stateDirectory }) {
    validateBinding(binding);
    try { ({ binding, config, request } = structuredClone({ binding, config, request })); }
    catch { fail('INVALID_ROUTING_INPUT'); }
    if (!isId(request?.requestId, 'record')) fail('INVALID_REQUEST_ID');
    let plan;
    try { plan = planIntake(config, request); }
    catch { fail('INVALID_INTAKE_PLAN'); }
    const { requestId, tenantId, installationId } = plan;
    const scope = [tenantId, installationId, requestId];
    const type = config.requestTypes.find(({ key }) => key === plan.typeKey);
    const routesByTeam = new Map(binding.routes.map((route) => [route.teamKey, route]));
    const expected = new Map();
    for (const lane of type.lanes) {
        if (lane.enabled && !routesByTeam.has(lane.teamKey)) fail('MISSING_TEAM_ROUTE');
        for (const templateKey of lane.taskTemplates) {
            const key = JSON.stringify([...scope, lane.key, templateKey]);
            expected.set(key, { teamKey: lane.teamKey, templateKey });
        }
    }
    const { central, routes } = binding;
    const requests = { ...central.requests, baseId: central.baseId };
    const tasks = { ...central.tasks, baseId: central.baseId };

    return withRoutingState(stateDirectory, binding, async (state) => {
        await validateMetadata(binding, client);
        const requestRows = await client.listRecords(central.baseId, {
            tableId: requests.tableId, fieldIds: [requests.fields.routingStatus],
            filterByFormula: `RECORD_ID() = "${requestId}"`, maxRecords: 1,
        });
        if (requestRows.length !== 1 || requestRows[0].id !== requestId) fail('REQUEST_NOT_FOUND');
        const currentStatus = requestRows[0].fields[requests.fields.routingStatus];
        if (currentStatus !== undefined && !requestStatuses.has(currentStatus)) fail('INVALID_REQUEST_STATUS');
        const readTasks = async (table, viewId) =>
            taskInventory(await scopedRecords(client, table, scope, viewId), table, expected, requestId);
        const centralTasks = await readTasks(tasks);
        const deliveries = new Map();
        for (const route of routes) {
            const records = await readTasks(route);
            for (const [key, work] of records) {
                if (!centralTasks.has(key) || deliveries.has(key)) fail('ORPHAN_OR_DUPLICATE_DELIVERY');
                deliveries.set(key, work);
            }
        }
        for (const [key, task] of centralTasks) {
            if (!routesByTeam.has(expected.get(key).teamKey)) fail('MISSING_TEAM_ROUTE');
            if (!deliveries.has(key) && task.status !== 'queued') fail('MISSING_TEAM_DELIVERY');
        }
        const pending = plan.tasks.filter(({ taskKey }) => !centralTasks.has(taskKey));
        if (centralTasks.size + pending.length === 0) fail('NO_ROUTING_TASKS');

        async function eligibleTasks() {
            const eligible = new Map();
            for (const route of routes) {
                const view = await readTasks(tasks, route.sourceViewId);
                for (const [key, row] of view) {
                    const task = centralTasks.get(key);
                    if (!task || task.id !== row.id || task.status !== row.status || task.title !== row.title) {
                        fail('SOURCE_VIEW_SNAPSHOT_CHANGED');
                    }
                    if (expected.get(key).teamKey !== route.teamKey || eligible.has(key)) fail('SOURCE_VIEW_TEAM_MISMATCH');
                    eligible.set(key, route);
                }
            }
            return eligible;
        }
        let eligible = await eligibleTasks();
        await state.pin();
        for (const { taskKey, templateKey } of pending) {
            const record = await writeTask(state, client, tasks, taskKey, expected.get(taskKey), requestId, templateKey);
            centralTasks.set(taskKey, { id: record.id, title: templateKey, status: 'queued' });
        }
        if (pending.length) eligible = await eligibleTasks();

        let delivered = 0;
        for (const [key, route] of eligible) {
            if (deliveries.has(key)) continue;
            const task = centralTasks.get(key);
            const row = await writeTask(state, client, route, key, expected.get(key), requestId, task.title);
            deliveries.set(key, { id: row.id, status: 'queued' });
            delivered++;
        }

        const taskStatuses = [];
        let synchronized = 0;
        for (const [key, task] of centralTasks) {
            const status = deliveries.get(key)?.status ?? task.status;
            if (status !== task.status) {
                await patchStatus(state, client, tasks, task.id, tasks.fields.status, status);
                synchronized++;
            }
            taskStatuses.push(status);
        }
        const status = aggregate(taskStatuses, plan.lanes);
        if (status !== currentStatus) {
            await patchStatus(state, client, requests, requestId, requests.fields.routingStatus, status);
        }
        return {
            version: 1, mode: 'request-routing', requestId, status,
            createdTasks: pending.length, delivered, synchronized, waitingForView: centralTasks.size - deliveries.size,
        };
    });
}
