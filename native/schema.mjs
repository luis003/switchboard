const text = (key, name) => ({ key, name, type: 'singleLineText' });
const notes = (key, name) => ({ key, name, type: 'multilineText' });
const link = (key, name, table) => ({
    key, name, type: 'multipleRecordLinks', options: { target: { pack: 'core', table }, crossBase: 'reject' },
});
const table = (key, name, primaryField, fields) => ({ key, name, primaryField, fields });

export const nativeContract = {
    requests: table('requests', 'Requests', 'title', [
        text('title', 'Title'), notes('details', 'Details'), text('location', 'Location'),
        text('type', 'Request Type'), text('status', 'Routing Status'),
    ]),
    tasks: table('tasks', 'Tasks', 'title', [
        text('title', 'Title'), notes('key', 'Task Key'), text('lane', 'Lane Key'),
        text('template', 'Template Key'), text('team', 'Team Key'), text('status', 'Status'),
        link('request', 'Request', 'requests'),
    ]),
    configuration: table('configuration', 'Switchboard Config', 'key', [
        text('key', 'Key'), text('approved', 'Approved'), notes('definition', 'Definition'),
    ]),
    state: table('state', 'Switchboard State', 'key', [
        text('key', 'Key'), text('token', 'Run Token'), notes('pending', 'Pending'), text('cursor', 'Cursor'),
    ]),
    work: table('work', 'Work', 'title', [
        text('title', 'Title'), text('status', 'Status'), notes('notes', 'Notes'), link('task', 'Task', 'tasks'),
    ]),
};

export function nativeInstallationInput({ workspaceId, name = 'Switchboard' }) {
    const { work, ...core } = nativeContract;
    const { requests, tasks, configuration, state } = structuredClone(core);
    const team = (key, name) => ({
        version: 1, key, revision: 1, placement: 'shared', forms: [], tables: [{ ...structuredClone(work), name }],
    });
    const packs = [{
        version: 1, key: 'core', revision: 1, placement: 'core',
        tables: [requests, tasks, configuration, state],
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
        'Switchboard State': [{ fields: { Key: 'runtime' } }],
        Requests: [{ fields: {
            Title: 'Set up a sample workspace', 'Request Type': 'workspace-setup',
            Location: 'Room 101', Details: 'Provision a loaner laptop and prepare one desk.',
        } }],
    };
}
