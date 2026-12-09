const text = (key, name) => ({ key, name, type: 'singleLineText' });
const notes = (key, name) => ({ key, name, type: 'multilineText' });
const link = (key, name, table) => ({
    key, name, type: 'multipleRecordLinks', options: { target: { pack: 'core', table }, crossBase: 'reject' },
});
const table = (key, name, primaryField, fields) => ({ key, name, primaryField, fields });
// Delay tracking: ISO 8601 UTC text, so values sort and DATETIME_PARSE() reads them in formulas.
const timingFields = {
    requests: [text('due', 'Due At')],
    tasks: [text('routed', 'Routed At'), text('started', 'Started At'), text('closed', 'Closed At')],
};
const eventFields = [
    text('recheck', 'Recheck Intake'), text('token', 'Routing Run Token'),
    notes('pending', 'Routing Pending'), notes('index', 'Routing Index'),
];

export const nativeContract = {
    requests: table('requests', 'Requests', 'title', [
        text('title', 'Title'), notes('details', 'Details'), text('location', 'Location'),
        text('type', 'Request Type'), text('status', 'Routing Status'), ...eventFields,
    ]),
    tasks: table('tasks', 'Tasks', 'title', [
        text('title', 'Title'), notes('key', 'Task Key'), text('lane', 'Lane Key'),
        text('template', 'Template Key'), text('team', 'Team Key'), text('status', 'Status'),
        link('request', 'Request', 'requests'),
    ]),
    configuration: table('configuration', 'Switchboard Config', 'key', [
        text('key', 'Key'), text('approved', 'Approved'), notes('definition', 'Definition'),
    ]),
    work: table('work', 'Work', 'title', [
        text('title', 'Title'), text('status', 'Status'), notes('notes', 'Notes'), link('task', 'Task', 'tasks'),
    ]),
    timing: timingFields,
    // Requests fields the engine always owns. Due At joins them only while delay tracking is installed.
    engineRequestKeys: ['status', 'recheck', 'token', 'pending', 'index'],
};

/**
 * True when delay tracking is installed: all four timing fields exist with their contract type.
 * Takes metadata API tables ({ name, fields: [{ name, type }] }); the automation script applies the same rule.
 */
export function nativeTimingInstalled(tables) {
    return Object.entries(timingFields).every(([tableKey, fields]) => {
        const table = tables.find(({ name }) => name === nativeContract[tableKey].name);
        return fields.every(({ name, type }) => table?.fields.some((field) => field.name === name && field.type === type));
    });
}

export function nativeInstallationInput({ workspaceId, name = 'Switchboard' }) {
    const { work, timing, engineRequestKeys, ...core } = nativeContract;
    const { requests, tasks, configuration } = structuredClone(core);
    requests.fields.push(...structuredClone(timing.requests));
    tasks.fields.push(...structuredClone(timing.tasks));
    const team = (key, name) => ({
        version: 1, key, revision: 1, placement: 'shared', forms: [], tables: [{ ...structuredClone(work), name }],
    });
    const packs = [{
        version: 1, key: 'core', revision: 3, placement: 'core',
        tables: [requests, tasks, configuration],
        forms: [{ key: 'submitRequest', name: 'Submit a Request', table: 'requests', fields: ['title', 'type', 'location', 'details'] }],
    }, team('it', 'IT Work'), team('facilities', 'Facilities Work')];
    return {
        version: 1, packs,
        topology: {
            version: 1, extension: 'none', bases: [{ key: 'intake', kind: 'new', name, workspaceId }],
            placements: packs.map(({ key: pack }) => ({ pack, base: 'intake' })),
        },
        snapshots: [],
    };
}

function withCoreFields(installationInput, additions, conflictCode) {
    const input = structuredClone(installationInput);
    const core = input.packs.find(({ key }) => key === 'core');
    let added = 0;
    for (const [tableKey, fields] of additions) {
        const spec = core?.tables.find(({ key }) => key === tableKey);
        if (!spec) throw new Error(tableKey === 'requests' ? 'NATIVE_REQUESTS_TABLE_MISSING' : 'NATIVE_TASKS_TABLE_MISSING');
        for (const field of fields) {
            const existing = spec.fields.find(({ key }) => key === field.key);
            if (!existing) {
                spec.fields.push(structuredClone(field));
                added++;
            } else if (existing.type !== field.type || existing.name !== field.name) throw new Error(conflictCode);
        }
    }
    if (added) core.revision++;
    return input;
}

/** Add event fields without removing tables or discarding previously bound IDs. */
export function withNativeEvents(installationInput) {
    return withCoreFields(installationInput, [['requests', eventFields]], 'NATIVE_EVENT_FIELD_CONFLICT');
}

/** Add delay-tracking fields (Due At, Routed At, Started At, Closed At) to an existing installation. */
export function withNativeTiming(installationInput) {
    return withCoreFields(installationInput, Object.entries(timingFields), 'NATIVE_TIMING_FIELD_CONFLICT');
}

export function nativeSeedRecords() {
    const config = {
        version: 1,
        revision: 'sample-v1',
        inputFields: [
            { key: 'location', name: 'Location', type: 'singleLineText' },
            { key: 'details', name: 'Details', type: 'multilineText' },
        ],
        routes: [
            { teamKey: 'it', tableName: 'IT Work' },
            { teamKey: 'facilities', tableName: 'Facilities Work' },
        ],
        requestTypes: [
            { key: 'workspace-setup', lanes: [
                {
                    key: 'equipment', teamKey: 'it', enabled: true, match: [],
                    requiredFields: ['details'], taskTemplates: ['Prepare equipment'],
                },
                {
                    key: 'room', teamKey: 'facilities', enabled: true,
                    match: [{ field: 'location', op: 'present' }],
                    requiredFields: ['location'], taskTemplates: ['Prepare work area'],
                },
            ] },
            { key: 'equipment-help', lanes: [
                {
                    key: 'equipment-help', teamKey: 'it', enabled: true, match: [],
                    requiredFields: ['details'], taskTemplates: ['Review equipment issue'],
                },
            ] },
        ],
    };
    return {
        'Switchboard Config': [{ fields: { Key: 'routing', Approved: 'yes', Definition: JSON.stringify(config, null, 2) } }],
        Requests: [{ fields: {
            Title: 'Set up a sample workspace', 'Request Type': 'workspace-setup',
            Location: 'Room 101', Details: 'Provision a loaner laptop and prepare one desk.',
        } }],
    };
}
