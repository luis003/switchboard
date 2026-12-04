import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { validatePack } from '../airtable/preview.mjs';
import { ConfigError, canonicalStringify, compileDraft, publishDraft, verifyPublication } from '../config/compiler.mjs';
import { planIntake } from '../planner.mjs';

function draft() {
    return {
        version: 1,
        name: 'Service Desk',
        tenantId: 'synthetic-tenant',
        installationId: 'synthetic-installation',
        tables: {
            workflows: [
                { key: 'facilities', enabled: true },
                { key: 'travel', enabled: true },
                { key: 'equipment', enabled: false },
            ],
            teams: [{ key: 'facilities' }, { key: 'finance' }, { key: 'operations' }, { key: 'unused' }],
            inputs: [
                { key: 'quoted', name: 'Quoted cost', type: 'number' },
                { key: 'afterHours', name: 'After hours', type: 'checkbox' },
                { key: 'region', name: 'Region', type: 'singleLineText' },
                { key: 'notes', name: 'Request notes', type: 'multilineText' },
            ],
            lanes: [
                { key: 'dispatch', workflowKey: 'facilities', teamKey: 'facilities', enabled: true },
                { key: 'approval', workflowKey: 'travel', teamKey: 'finance', enabled: true },
                { key: 'book', workflowKey: 'travel', teamKey: 'operations', enabled: true },
                { key: 'audit', workflowKey: 'travel', teamKey: 'operations', enabled: false },
                { key: 'procure', workflowKey: 'equipment', teamKey: 'operations', enabled: true },
            ],
            conditions: [
                { key: 'dispatch-shift', laneKey: 'dispatch', fieldKey: 'afterHours', op: 'equals', value: false },
                { key: 'approval-cost', laneKey: 'approval', fieldKey: 'quoted', op: 'equals', value: 5000 },
                { key: 'approval-region', laneKey: 'approval', fieldKey: 'region', op: 'notEquals', value: 'local' },
                { key: 'book-region', laneKey: 'book', fieldKey: 'region', op: 'present' },
                { key: 'procure-region', laneKey: 'procure', fieldKey: 'region', op: 'equals', value: 'local' },
            ],
            requirements: [{ key: 'approval-notes', laneKey: 'approval', fieldKey: 'notes' }],
            templates: [
                { key: 'review', laneKey: 'dispatch' },
                { key: 'review', laneKey: 'approval' },
                { key: 'reserve', laneKey: 'book' },
                { key: 'collect', laneKey: 'audit' },
                { key: 'quote', laneKey: 'procure' },
            ],
        },
    };
}

function assertConfigError(code, path) {
    return (error) => error instanceof ConfigError && error.code === code && error.path === path;
}

function plan(pack, typeKey, fields) {
    const { tenantId, installationId } = pack.config;
    return planIntake(pack.config, { tenantId, installationId, requestId: 'request-1', typeKey, fields });
}

test('compiled workflows route tasks using existing planner semantics', () => {
    const pack = compileDraft(draft());
    assert.doesNotThrow(() => validatePack(pack));
    assert.equal(pack.inputFields.length, 4);
    const travel = plan(pack, 'travel', { quoted: 5000, region: 'remote', notes: 'Budget reserved' });
    assert.deepEqual(travel.tasks.map(({ teamKey, templateKey }) => ({ teamKey, templateKey })), [
        { teamKey: 'finance', templateKey: 'review' },
        { teamKey: 'operations', templateKey: 'reserve' },
    ]);
    assert.deepEqual(new Map(travel.lanes.map(({ laneKey, status }) => [laneKey, status])), new Map([
        ['approval', 'ready'], ['audit', 'disabled'], ['book', 'ready'],
    ]));
    assert.equal(plan(pack, 'facilities', { afterHours: false }).tasks[0].teamKey, 'facilities');
    assert.equal(plan(pack, 'facilities', {}).lanes[0].status, 'unmatched');
    assert.equal(plan(pack, 'equipment', { region: 'local' }).lanes[0].status, 'disabled');

    const approval = (fields) => plan(pack, 'travel', fields).lanes.find(({ laneKey }) => laneKey === 'approval');
    assert.deepEqual(approval({ quoted: 5000, region: 'remote' }).missingFields, ['notes']);
    assert.equal(approval({ quoted: 5000, region: 'local', notes: 'Budget reserved' }).status, 'unmatched');
    assert.equal(approval({ quoted: 0, region: 'remote', notes: 'Budget reserved' }).status, 'unmatched');
    assert.equal(approval({ quoted: 5000, notes: 'Budget reserved' }).status, 'unmatched');
});

test('swapped table rows and object members give exactly the same publication', () => {
    const source = draft();
    const reversed = { ...source, tables: Object.fromEntries(Object.entries(source.tables).reverse().map(([table, rows]) =>
        [table, [...rows].reverse().map((row) => Object.fromEntries(Object.entries(row).reverse()))])) };
    const publication = publishDraft(source);
    assert.deepEqual(publishDraft(reversed), publication);
    assert.equal(publication.pack.config.revision,
        'cfg-' + createHash('sha256').update(canonicalStringify(publication.source)).digest('hex'));
    assert.equal(canonicalStringify({ '2': 2, '10': 10, b: [2, 1], A: 0 }), '{"10":10,"2":2,"A":0,"b":[2,1]}');
});

test('revision depends on source rows even when planner behavior is unchanged', () => {
    const source = draft();
    const published = publishDraft(source);
    source.tables.lanes.find(({ key }) => key === 'procure').enabled = false;
    source.tables.teams.find(({ key }) => key === 'unused').key = 'still-unused';
    const revised = publishDraft(source);
    const { revision, ...config } = revised.pack.config;
    const { revision: priorRevision, ...priorConfig } = published.pack.config;
    assert.notEqual(revision, priorRevision);
    assert.deepEqual(config, priorConfig);
});

test('publication and verification each return deeply frozen detached values', () => {
    const source = draft();
    const published = publishDraft(source);
    source.tables.inputs[0].name = 'Changed';
    source.tables.templates.pop();
    assert.equal(published.source.tables.templates.length, 5);
    assert.equal(published.pack.inputFields.find(({ key }) => key === 'quoted').name, 'Quoted cost');
    assert.throws(() => published.source.tables.workflows[0].enabled = false, TypeError);
    assert.throws(() => published.pack.config.requestTypes[0].lanes.pop(), TypeError);

    const stored = JSON.parse(JSON.stringify(published));
    const verified = verifyPublication(stored);
    assert.deepEqual(verified, published);
    assert.notEqual(verified, stored);
    assert.notEqual(verified.pack, stored.pack);
    stored.pack.config.revision = 'changed';
    assert.equal(verified.pack.config.revision, published.pack.config.revision);
    assert.throws(() => verified.pack.inputFields[0].name = 'Changed', TypeError);
});

test('verification rejects source edits, malformed publications, and generated pack edits', () => {
    const published = publishDraft(draft());
    for (const edit of [
        (copy) => copy.source.tables.teams.reverse(),
        (copy) => copy.source.tables.teams.find(({ key }) => key === 'unused').key = 'changed',
        (copy) => copy.pack.config.revision = 'cfg-corrupt',
        (copy) => copy.pack.config.requestTypes[0].lanes[0].enabled = true,
        (copy) => copy.pack.inputFields.push(copy.pack.inputFields[0]),
        (copy) => Object.defineProperty(copy.pack.config, 'revision', { get() { assert.fail('accessor executed'); } }),
    ]) {
        const copy = structuredClone(published);
        edit(copy);
        assert.throws(() => verifyPublication(copy), (error) =>
            error instanceof ConfigError && error.code === 'PUBLICATION_MISMATCH');
    }
    assert.throws(() => verifyPublication({ ...published, kind: 'draft' }),
        assertConfigError('INVALID_PUBLICATION', 'publication'));
});

test('every row requires valid values and references even when disabled or unreferenced', () => {
    const cases = [
        [(tables) => tables.lanes[4].teamKey = 'secret-invalid-team', 'UNKNOWN_REFERENCE', 'lanes[4].teamKey'],
        [(tables) => tables.lanes[3].workflowKey = 'missing', 'UNKNOWN_REFERENCE', 'lanes[3].workflowKey'],
        [(tables) => tables.lanes[4].enabled = 'true', 'INVALID_ENABLED', 'lanes[4].enabled'],
        [(tables) => tables.conditions[4].fieldKey = 'missing', 'UNKNOWN_REFERENCE', 'conditions[4].fieldKey'],
        [(tables) => tables.conditions[4].value = 123, 'PREDICATE_TYPE_MISMATCH', ''],
        [(tables) => tables.conditions[3].value = false, 'INVALID_SHAPE', 'conditions[3]'],
        [(tables) => tables.conditions[3].op = 'greaterThan', 'UNSUPPORTED_PREDICATE', 'conditions[3].op'],
        [(tables) => tables.requirements[0].laneKey = 'missing', 'UNKNOWN_REFERENCE', 'requirements[0].laneKey'],
        [(tables) => tables.templates[0].laneKey = 'missing', 'UNKNOWN_REFERENCE', 'templates[0].laneKey'],
        [(tables) => tables.teams[3].key = '', 'INVALID_KEY', 'teams[3].key'],
        [(tables) => tables.inputs[3].type = 'date', 'UNSUPPORTED_TYPE', 'inputs[3].type'],
    ];
    for (const [edit, code, suffix] of cases) {
        const source = draft();
        edit(source.tables);
        const path = suffix ? 'draft.tables.' + suffix : 'draft.tables';
        assert.throws(() => publishDraft(source), assertConfigError(code, path));
    }
    const source = draft();
    source.tables.lanes[4].teamKey = 'secret-invalid-team';
    assert.throws(() => compileDraft(source), (error) => !error.message.includes('secret-invalid-team'));
});

test('duplicate identities, duplicate requirements and empty workflow or lane fail validation', () => {
    for (const [table, index] of Object.entries({
        workflows: 0, teams: 0, inputs: 0, lanes: 0, conditions: 0, requirements: 0, templates: 0,
    })) {
        const source = draft();
        const rows = source.tables[table];
        const path = 'draft.tables.' + table + '[' + rows.length + '].key';
        rows.push({ ...rows[index] });
        assert.throws(() => compileDraft(source), assertConfigError('DUPLICATE_KEY', path));
    }

    const source = draft();
    source.tables.requirements.push({ key: 'duplicate-notes', laneKey: 'approval', fieldKey: 'notes' });
    assert.throws(() => compileDraft(source),
        assertConfigError('DUPLICATE_REQUIREMENT', 'draft.tables.requirements[1].fieldKey'));

    const missingLane = draft();
    missingLane.tables.workflows.push({ key: 'orphan', enabled: false });
    assert.throws(() => compileDraft(missingLane), assertConfigError('MISSING_LANE', 'draft.tables.workflows[3]'));

    const missingTemplate = draft();
    missingTemplate.tables.templates.pop();
    assert.throws(() => compileDraft(missingTemplate), assertConfigError('MISSING_TEMPLATE', 'draft.tables.lanes[4]'));

    const empty = draft();
    empty.tables.workflows = [];
    assert.throws(() => compileDraft(empty), assertConfigError('EMPTY_WORKFLOWS', 'draft.tables.workflows'));
});

test('validates row, field, workflow, and template limits', () => {
    const tooManyTeams = draft();
    tooManyTeams.tables.teams = Array.from({ length: 1001 }, (_, i) => ({ key: 'team-' + i }));
    assert.throws(() => compileDraft(tooManyTeams), assertConfigError('ROW_LIMIT', 'draft.tables.teams'));

    for (const [table, rows] of [
        ['inputs', Array.from({ length: 101 }, (_, index) => ({
            key: 'input-' + index, name: 'Input ' + index, type: 'singleLineText',
        }))],
        ['workflows', Array.from({ length: 26 }, (_, index) => ({ key: 'workflow-' + index, enabled: false }))],
        ['templates', Array.from({ length: 11 }, (_, index) => ({ key: 'template-' + index, laneKey: 'approval' }))],
    ]) {
        const source = draft();
        source.tables[table].push(...rows);
        if (table === 'workflows') {
            rows.forEach(({ key }) => {
                source.tables.lanes.push({ key, enabled: true, workflowKey: key, teamKey: 'finance' });
                source.tables.templates.push({ key: 'template', laneKey: key });
            });
        }
        assert.throws(() => compileDraft(source), assertConfigError('INVALID_PACK', 'draft.tables'));
    }
});

test('plain JSON shape rejects tampered objects and arrays without evaluating getters', () => {
    const source = draft();
    Object.defineProperty(source.tables.conditions[0], 'op', {
        enumerable: true,
        get() { assert.fail('accessor executed'); },
    });
    assert.throws(() => compileDraft(source), assertConfigError('INVALID_SHAPE', 'draft.tables.conditions[0]'));

    const sparse = draft();
    delete sparse.tables.teams[1];
    assert.throws(() => compileDraft(sparse), assertConfigError('INVALID_SHAPE', 'draft.tables.teams'));

    const extraProperty = draft();
    extraProperty.tables.teams[Symbol.iterator] = () => assert.fail('iterator executed');
    assert.throws(() => compileDraft(extraProperty), assertConfigError('INVALID_SHAPE', 'draft.tables.teams'));

    const injected = draft();
    injected.tables.teams[0] = JSON.parse('{"key":"facilities","__proto__":{}}');
    assert.throws(() => compileDraft(injected), assertConfigError('INVALID_SHAPE', 'draft.tables.teams[0]'));

    const exotic = draft();
    exotic.tables.teams[0] = Object.assign(Object.create({ inherited: true }), { key: 'facilities' });
    assert.throws(() => compileDraft(exotic), assertConfigError('INVALID_SHAPE', 'draft.tables.teams[0]'));
});

test('opaque keys resembling prototype members retain their own identities', () => {
    const source = draft();
    source.tables.teams.push({ key: '__proto__' });
    source.tables.inputs.push({ key: 'constructor', type: 'singleLineText', name: 'Contact' });
    source.tables.lanes.push({ key: 'toString', workflowKey: 'travel', teamKey: '__proto__', enabled: true });
    source.tables.conditions.push({ key: 'contact', laneKey: 'toString', fieldKey: 'constructor', op: 'present' });
    source.tables.templates.push({ key: 'review', laneKey: 'toString' });
    const pack = compileDraft(source);
    assert.equal(plan(pack, 'travel', {}).tasks.length, 0);
    assert.equal(plan(pack, 'travel', { constructor: 'Contact' }).tasks[0].teamKey, '__proto__');
});
