import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildIntakeKit, intakeFingerprint, prefillLink, validateIntakeSpec } from '../intake/build.mjs';
import { readLiveBase, syncIntakeSpec } from '../intake/sync.mjs';
import { nativeTimingInstalled } from '../native/schema.mjs';

const spec = JSON.parse(readFileSync(new URL('../intake/example.json', import.meta.url), 'utf8'));
const routing = { revision: 'example-1', requestTypes: [{ key: 'product-launch', lanes: [] }] };
const clone = () => structuredClone(spec);
const base = { Title: 'Launch & learn', 'Request Type': 'product-launch', Details: 'Line one\nLine two', 'Requested By': 'Priya' };

function code(fn) {
    try { fn(); } catch (error) { return error.code; }
    return 'NO_ERROR';
}

const table = (extra = []) => ({
    name: 'Requests',
    fields: [
        { name: 'Title', type: 'singleLineText' },
        { name: 'Details', type: 'multilineText' },
        { name: 'Request Type', type: 'singleLineText' },
        { name: 'Routing Status', type: 'singleLineText' },
        { name: 'Routing Run Token', type: 'singleLineText' },
        { name: 'Tasks', type: 'multipleRecordLinks' },
        { name: 'Priority', type: 'singleSelect', options: { choices: [{ name: 'High' }, { name: 'Low' }] } },
        ...extra,
    ],
});

test('example spec validates against its routing definition', () => {
    assert.equal(validateIntakeSpec(clone(), routing).name, 'marketing-requests');
});

test('rejects request types the routing definition does not know', () => {
    const input = clone();
    input.requestTypes[0].key = 'office-move';
    assert.equal(code(() => validateIntakeSpec(input, routing)), 'INTAKE_REQUEST_TYPE_NOT_ROUTED');
});

test('rejects engine fields, unsupported types, bad choices and missing core fields', () => {
    const reserved = clone(); reserved.fields[2].name = 'Routing Status';
    assert.equal(code(() => validateIntakeSpec(reserved)), 'INTAKE_FIELD_RESERVED');
    const formula = clone(); formula.fields[2].type = 'formula';
    assert.equal(code(() => validateIntakeSpec(formula)), 'INTAKE_FIELD_TYPE_UNSUPPORTED');
    const comma = clone(); comma.fields[6].options.push('Web, mobile');
    assert.equal(code(() => validateIntakeSpec(comma)), 'INTAKE_FIELD_OPTIONS_INVALID');
    const noType = clone(); noType.fields[1].ask = false;
    assert.equal(code(() => validateIntakeSpec(noType)), 'INTAKE_FIELD_MISSING');
    const undescribed = clone(); undescribed.requestTypes[0].description = null;
    assert.equal(code(() => validateIntakeSpec(undescribed)), 'INTAKE_REQUEST_TYPE_UNDESCRIBED');
});

test('a field a lane needs before work starts must be asked and is enforced in the link', () => {
    const unasked = clone(); unasked.fields[2].ask = false;
    assert.equal(code(() => validateIntakeSpec(unasked)), 'INTAKE_TYPE_NEEDS_UNASKED');
    const optional = clone(); delete optional.fields[2].required;
    const { Details: _, ...noDetails } = base;
    assert.equal(code(() => prefillLink(optional, noDetails)), 'INTAKE_VALUE_REQUIRED');
    assert.match(buildIntakeKit(clone())['chatgpt/instructions.md'], /Needed before work can start: Details\./);
});

test('rejects non-Airtable form links and unknown spec keys', () => {
    const input = clone();
    input.formUrl = 'https://example.com/shrSynthetic00000';
    assert.equal(code(() => validateIntakeSpec(input)), 'INTAKE_FORM_URL_INVALID');
    assert.equal(code(() => validateIntakeSpec({ ...clone(), token: 'x' })), 'INTAKE_SPEC_INVALID');
});

test('prefill link encodes each field type and hides the source field', () => {
    const input = { ...clone(), source: { field: 'Submitted Via', value: 'assistant' } };
    const url = new URL(prefillLink(input, {
        ...base, Priority: 'High', 'Due Date': '2027-01-15', Channels: ['Email', 'Web', 'Email'],
    }));
    assert.equal(url.origin + url.pathname, input.formUrl);
    assert.equal(url.searchParams.get('prefill_Title'), 'Launch & learn');
    assert.equal(url.searchParams.get('prefill_Request Type'), 'product-launch');
    assert.equal(url.searchParams.get('prefill_Details'), 'Line one\nLine two');
    assert.equal(url.searchParams.get('prefill_Due Date'), '2027-01-15');
    assert.equal(url.searchParams.get('prefill_Channels'), 'Email,Web');
    assert.equal(url.searchParams.get('hide_Submitted Via'), 'true');
    assert.ok(!url.search.includes('+'));
});

test('prefill link rejects bad values, unknown or switched-off fields and missing required ones', () => {
    assert.equal(code(() => prefillLink(clone(), { ...base, 'Request Type': 'nope' })), 'INTAKE_VALUE_TYPE_UNKNOWN');
    assert.equal(code(() => prefillLink(clone(), { ...base, Priority: 'Urgent' })), 'INTAKE_VALUE_INVALID');
    assert.equal(code(() => prefillLink(clone(), { ...base, 'Due Date': '2027-02-30' })), 'INTAKE_VALUE_INVALID');
    assert.equal(code(() => prefillLink(clone(), { ...base, Channels: 'Email' })), 'INTAKE_VALUE_INVALID');
    assert.equal(code(() => prefillLink(clone(), { ...base, Location: 'HQ' })), 'INTAKE_VALUE_UNMAPPED');
    assert.equal(code(() => prefillLink(clone(), { ...base, Budget: 500 })), 'INTAKE_VALUE_UNMAPPED');
    const { 'Requested By': _, ...missing } = base;
    assert.equal(code(() => prefillLink(clone(), missing)), 'INTAKE_VALUE_REQUIRED');
});

test('kit lists the configured fields and choices, with no engine fields to fill', () => {
    const files = buildIntakeKit(clone(), routing);
    assert.deepEqual(Object.keys(files).sort(), [
        'chatgpt/instructions.md', 'chatgpt/prefill_link.py',
        'claude/marketing-requests/SKILL.md', 'claude/marketing-requests/scripts/prefill_link.py',
    ]);
    const skill = files['claude/marketing-requests/SKILL.md'];
    assert.match(skill, /^---\nname: marketing-requests\ndescription: /);
    // The description must be a quoted scalar: it contains ": ", which breaks unquoted YAML.
    const descriptionLine = skill.split('\n')[2];
    assert.match(JSON.parse(descriptionLine.slice('description: '.length)), /matches: Product launch/);
    assert.match(skill, /Submit this\?/);
    assert.match(skill, /\*\*Requested By\*\* \(required; short text\)/);
    assert.match(skill, /\*\*Priority\*\* \(optional; exactly one of: High, Medium, Low\)/);
    assert.ok(!skill.includes('**Budget**'), 'switched-off field is not asked');
    assert.ok(skill.includes(intakeFingerprint(clone())));
    assert.match(skill, /appSynthetic00000/);
    assert.ok(!files['chatgpt/instructions.md'].includes('connector'));
    assert.ok(files['chatgpt/instructions.md'].length < 8000, 'GPT instructions limit');
    for (const content of Object.values(files)) assert.ok(!content.includes('—'), 'no em-dashes');
});

test('fingerprint changes with fields, choices, types and routing revision only', () => {
    const before = intakeFingerprint(clone());
    const reworded = clone(); reworded.fields[2].ask = 'Different question.';
    assert.equal(intakeFingerprint(reworded), before);
    const choice = clone(); choice.fields[4].options.push('Urgent');
    assert.notEqual(intakeFingerprint(choice), before);
    const revision = clone(); revision.routingRevision = 'example-2';
    assert.notEqual(intakeFingerprint(revision), before);
});

test('first sync builds a spec from the base with new fields switched off', () => {
    const result = syncIntakeSpec({
        table: table(), routing,
        defaults: { name: 'marketing-requests', displayName: 'Marketing Requests', formUrl: spec.formUrl },
    });
    assert.deepEqual(result.spec.fields.map(({ name, ask }) => [name, ask !== false]), [
        ['Title', true], ['Details', false], ['Request Type', true], ['Priority', false],
    ]);
    assert.deepEqual(result.spec.fields[3].options, ['High', 'Low']);
    assert.deepEqual(result.skipped.map(({ name }) => name), ['Tasks']);
    assert.equal(result.spec.requestTypes[0].description, null);
    assert.equal(code(() => validateIntakeSpec(result.spec)), 'INTAKE_REQUEST_TYPE_UNDESCRIBED');
});

test('resync keeps wording, follows renamed choices, new fields and new request types', () => {
    const previous = clone();
    const result = syncIntakeSpec({
        previous,
        table: table([
            { name: 'Requested By', type: 'singleLineText' },
            { name: 'Cost Center', type: 'singleLineText' },
            { name: 'Approver', type: 'singleCollaborator' },
        ]),
        routing: {
            revision: 'example-2', inputFields: [{ key: 'details', name: 'Details' }, { key: 'who', name: 'Requested By' }],
            requestTypes: [
                { key: 'product-launch', lanes: [{ enabled: true, requiredFields: ['details', 'who'] }, { enabled: false, requiredFields: ['x'] }] },
                { key: 'press-release', lanes: [] },
            ],
        },
    });
    const byName = Object.fromEntries(result.spec.fields.map((field) => [field.name, field]));
    assert.equal(byName['Requested By'].ask, previous.fields[3].ask);
    assert.equal(byName['Requested By'].required, true);
    assert.deepEqual(byName.Priority.options, ['High', 'Low']);
    assert.equal(byName['Cost Center'].ask, false);
    assert.ok(!byName.Channels && !byName['Due Date']);
    assert.equal(result.spec.requestTypes[1].label, 'Press release');
    assert.deepEqual(result.spec.requestTypes[0].needs, ['Details', 'Requested By']);
    assert.equal(result.spec.requestTypes[1].needs, undefined);
    const text = result.changes.join('\n');
    for (const expected of ['Priority: choices removed Medium', 'new field Cost Center', 'removed Channels',
        'new request type press-release', 'routing revision example-1 -> example-2', 'product-launch: needed before work can start is now Details, Requested By']) assert.ok(text.includes(expected), expected);
    assert.ok(result.skipped.some(({ name, reason }) => name === 'Approver' && /email field/.test(reason)));
    assert.notEqual(result.fingerprint, intakeFingerprint(previous));
});

test('a hidden source field survives sync and build', () => {
    const previous = { ...clone(), source: { field: 'Submitted Via', value: 'assistant' } };
    const result = syncIntakeSpec({ previous, table: table([{ name: 'Submitted Via', type: 'singleLineText' }]), routing });
    assert.equal(result.spec.fields.find(({ name }) => name === 'Submitted Via').ask, false);
    const url = new URL(prefillLink(validateIntakeSpec(result.spec, routing), { Title: 'T', 'Request Type': 'product-launch', Details: 'D' }));
    assert.equal(url.searchParams.get('prefill_Submitted Via'), 'assistant');
    const asked = structuredClone(result.spec);
    asked.fields.find(({ name }) => name === 'Submitted Via').ask = 'Where did this come from?';
    assert.equal(code(() => validateIntakeSpec(asked, routing)), 'INTAKE_SOURCE_INVALID');
});

test('Due At belongs to Switchboard only while delay tracking is installed', () => {
    const previous = clone();
    previous.fields.push({ name: 'Due At', type: 'date', ask: 'When do you need it?' });
    const own = syncIntakeSpec({ previous, table: table([{ name: 'Due At', type: 'date' }]), routing });
    assert.equal(own.spec.fields.find(({ name }) => name === 'Due At').ask, 'When do you need it?');
    validateIntakeSpec(own.spec, routing);
    const tracked = syncIntakeSpec({ previous, table: table([{ name: 'Due At', type: 'singleLineText' }]), routing, timing: true });
    assert.ok(!tracked.spec.fields.some(({ name }) => name === 'Due At'));
    assert.ok(tracked.changes.some((line) => line.startsWith('removed Due At: Switchboard writes this field itself')));
    const tables = (dueType) => [
        { name: 'Requests', fields: [{ name: 'Due At', type: dueType }] },
        { name: 'Tasks', fields: ['Routed At', 'Started At', 'Closed At'].map((name) => ({ name, type: 'singleLineText' })) },
    ];
    assert.equal(nativeTimingInstalled(tables('singleLineText')), true);
    assert.equal(nativeTimingInstalled(tables('date')), false);
    assert.equal(nativeTimingInstalled(tables('singleLineText').slice(0, 1)), false);
});

test('sync refuses a table that is not a Switchboard Requests table', () => {
    const notSwitchboard = { fields: [{ name: 'Title', type: 'singleLineText' }] };
    assert.equal(code(() => syncIntakeSpec({ previous: clone(), table: notSwitchboard, routing })), 'INTAKE_SYNC_NOT_SWITCHBOARD');
});

test('python script builds the same link as the JavaScript builder', (t) => {
    let python;
    for (const candidate of ['python3', 'python']) {
        try { execFileSync(candidate, ['--version'], { stdio: 'ignore' }); python = candidate; break; } catch { /* next */ }
    }
    if (!python) return t.skip('python not installed');
    const input = { ...clone(), source: { field: 'Submitted Via', value: 'assistant' } };
    const dir = mkdtempSync(join(tmpdir(), 'switchboard-intake-'));
    const script = join(dir, 'prefill_link.py');
    writeFileSync(script, buildIntakeKit(input)['chatgpt/prefill_link.py']);
    const values = { ...base, Title: 'Launch & learn: 50% off', Details: 'Line one\nLine "two"', Priority: 'Low',
        'Due Date': '2027-01-15', Channels: ['Web', 'Events'] };
    const fromPython = new URL(execFileSync(python, [script, JSON.stringify(values)], { encoding: 'utf8' }).trim());
    const fromJs = new URL(prefillLink(input, values));
    assert.deepEqual([...fromPython.searchParams], [...fromJs.searchParams]);
    assert.throws(() => execFileSync(python, [script, JSON.stringify({ ...values, Priority: 'Urgent' })], { stdio: 'pipe' }));
});

test('readLiveBase reports whether delay tracking is installed', async () => {
    const field = (id, name, type = 'singleLineText') => ({ id: 'fld' + id.padStart(14, '0'), name, type });
    const schema = (withClosed) => ({ tables: [
        { id: 'tbl00000000000001', name: 'Requests', fields: [field('1', 'Title'), field('2', 'Request Type'), field('3', 'Due At')] },
        { id: 'tbl00000000000002', name: 'Tasks', fields: [field('4', 'Routed At'), field('5', 'Started At'),
            ...(withClosed ? [field('6', 'Closed At')] : [])] },
        { id: 'tbl00000000000003', name: 'Switchboard Config', fields: [field('7', 'Key'), field('8', 'Approved'), field('9', 'Definition')] },
    ] });
    const records = { records: [{ id: 'rec00000000000001', fields: {
        fld00000000000007: 'routing', fld00000000000008: 'yes', fld00000000000009: JSON.stringify(routing),
    } }] };
    for (const withClosed of [true, false]) {
        const fetchImpl = async (url) => new Response(JSON.stringify(String(url).includes('/meta/') ? schema(withClosed) : records),
            { status: 200, headers: { 'content-type': 'application/json' } });
        const result = await readLiveBase({ token: 'synthetic-token', baseId: 'app00000000000001', fetchImpl });
        assert.equal(result.timing, withClosed);
    }
});
