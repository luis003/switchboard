import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SNAPSHOT_LIMIT } from '../cli-support.mjs';
import { exampleInstallation, exampleUpgrade, runInstallationDemo } from '../installation/examples.mjs';
import { planInstallation, validateInstallationInput } from '../installation/planner.mjs';

function errorCode(code) {
    return (error) => error.code === code;
}

function hasBlocker(input, code) {
    assert.ok(planInstallation(input).blockers.some((issue) => issue.code === code), code);
}

test('shared base emits native links after tables, and split bases emit explicit undelivered contracts', () => {
    const { shared, split } = runInstallationDemo();
    assert.deepEqual(shared.blockers, []);
    assert.deepEqual(split.blockers, []);
    assert.equal(shared.operations.filter(({ kind }) => kind === 'createBase').length, 1);
    assert.equal(split.operations.filter(({ kind }) => kind === 'createBase').length, 3);
    assert.ok(shared.operations.findLastIndex(({ kind }) => kind === 'createTable') <
        shared.operations.findIndex(({ kind }) => kind === 'createField'));
    const nativeLinks = shared.operations.filter(({ contract }) => contract?.type === 'multipleRecordLinks');
    assert.equal(nativeLinks.length, 2);
    assert.deepEqual(nativeLinks[0].contract.options.target, { pack: 'core', table: 'requests' });
    assert.equal(split.operations.filter(({ contract }) => contract?.type === 'multipleRecordLinks').length, 0);
    assert.deepEqual(split.deliveryContracts.map(({ declaringField, referencedTable, execution }) =>
        [declaringField.pack, declaringField.base, declaringField.field, referencedTable.pack, referencedTable.base, execution]), [
        ['facilities', 'facilities', 'request', 'core', 'intake', 'unavailable'],
        ['it', 'it', 'request', 'core', 'intake', 'unavailable'],
    ]);
    assert.equal(split.capabilities.crossBaseDeliveryExecution, false);
    assert.equal(shared.capabilities.runtimeReady, false);
    assert.equal(split.capabilities.runtimeReady, false);
    assert.deepEqual(shared.manualSteps.map(({ kind, fields }) => [kind, fields]), [
        ['configureNativeForm', ['title', 'details']],
    ]);
});

test('marketplace extension is an optional manual task', () => {
    const input = exampleInstallation();
    const original = planInstallation(input);
    input.topology.extension = 'marketplace';
    const plan = planInstallation(input);
    assert.deepEqual(plan.blockers, []);
    assert.deepEqual(plan.operations, original.operations);
    assert.notEqual(plan.fingerprint, original.fingerprint);
    assert.deepEqual(plan.manualSteps.at(-1), { kind: 'installMarketplaceExtension', optional: true });
    assert.equal(plan.capabilities.marketplaceExtensionRequired, false);
});

test('upgrades bind IDs, retain actual names and disregard unrelated custom fields', () => {
    const { upgrade, migrationConflict } = runInstallationDemo();
    assert.deepEqual(upgrade.blockers, []);
    assert.deepEqual(upgrade.operations.map(({ kind, actualName, field }) => [kind, actualName, field]), [
        ['useBase', undefined, undefined],
        ['keepTable', 'Our Request Queue', undefined],
        ['createField', undefined, 'contact'],
        ['keepField', 'More Information', 'details'],
        ['keepField', 'Short Summary', 'title'],
    ]);
    const create = upgrade.operations.find(({ kind }) => kind === 'createField');
    assert.equal(Object.hasOwn(create, 'fieldId'), false);
    assert.ok(!JSON.stringify(upgrade.operations).includes('Team Annotation'));
    assert.ok(migrationConflict.blockers.some(({ code }) => code === 'FIELD_MIGRATION_REQUIRED'));
});

test('existing bases need complete snapshots and same-name objects are never adopted', () => {
    const input = exampleUpgrade();
    delete input.previous;
    input.packs[0].tables[0].name = 'our request queue';
    hasBlocker(input, 'TABLE_NAME_COLLISION');
    input.snapshots = [];
    hasBlocker(input, 'SNAPSHOT_REQUIRED');
    assert.deepEqual(planInstallation(input).operations, []);

    const empty = exampleUpgrade();
    delete empty.previous;
    empty.snapshots[0].tables = [];
    assert.deepEqual(planInstallation(empty).blockers, []);
    assert.equal(planInstallation(empty).operations[1].kind, 'createTable');

    const custom = exampleUpgrade();
    custom.snapshots[0].tables[0].fields[2].name = 'contact';
    hasBlocker(custom, 'FIELD_NAME_COLLISION');
});

test('removed, recreated, moved, wrong-type and changed-primary bindings require intervention', () => {
    const staleTable = exampleUpgrade();
    staleTable.snapshots[0].tables[0].id = 'tblSynthetic00002';
    hasBlocker(staleTable, 'TABLE_BINDING_MISSING');

    const staleField = exampleUpgrade();
    staleField.snapshots[0].tables[0].fields[1].id = 'fldSynthetic00004';
    hasBlocker(staleField, 'FIELD_BINDING_MISSING');

    const wrongType = exampleUpgrade();
    wrongType.snapshots[0].tables[0].fields[1].type = 'singleLineText';
    hasBlocker(wrongType, 'FIELD_CONTRACT_DRIFT');

    const wrongPrimary = exampleUpgrade();
    wrongPrimary.snapshots[0].tables[0].primaryFieldId = 'fldSynthetic00002';
    hasBlocker(wrongPrimary, 'PRIMARY_FIELD_DRIFT');

    const primaryRenamedByPack = exampleUpgrade();
    primaryRenamedByPack.packs[0].tables[0].fields[0].name = 'Headline';
    hasBlocker(primaryRenamedByPack, 'FIELD_MIGRATION_REQUIRED');

    const moved = exampleUpgrade();
    moved.topology.bases[0].key = 'different';
    moved.topology.placements[0].base = 'different';
    hasBlocker(moved, 'BASE_BINDING_CHANGED');
    hasBlocker(moved, 'TABLE_MOVE_REQUIRES_MIGRATION');

    const removed = exampleUpgrade();
    removed.packs[0].forms[0].fields.pop();
    removed.packs[0].tables[0].fields.splice(1, 1);
    hasBlocker(removed, 'FIELD_REMOVAL_REQUIRES_MIGRATION');

    const downgraded = exampleUpgrade();
    downgraded.previous.packs[0].revision = 3;
    hasBlocker(downgraded, 'PACK_DOWNGRADE');
});

test('invalid topology, duplicate keys, name collisions and prototype keys are rejected', () => {
    const missingCore = exampleInstallation();
    missingCore.packs.shift();
    assert.throws(() => planInstallation(missingCore), errorCode('CORE_REQUIRED'));

    const missingPlacement = exampleInstallation();
    missingPlacement.topology.placements.pop();
    assert.throws(() => planInstallation(missingPlacement), errorCode('INVALID_TOPOLOGY'));

    const disallowedPlacement = exampleInstallation('split');
    disallowedPlacement.packs[1].placement = 'shared';
    assert.throws(() => planInstallation(disallowedPlacement), errorCode('INVALID_PLACEMENT'));

    const duplicateKey = exampleInstallation();
    duplicateKey.packs.push(duplicateKey.packs[0]);
    assert.throws(() => planInstallation(duplicateKey), errorCode('DUPLICATE_KEY'));

    const tableCollision = exampleInstallation();
    tableCollision.packs[1].tables[0].name = 'requests';
    assert.throws(() => planInstallation(tableCollision), errorCode('DUPLICATE_NAME'));

    const badKey = exampleInstallation();
    badKey.packs[0].tables[0].fields[0].key = 'constructor';
    assert.throws(() => planInstallation(badKey), errorCode('INVALID_KEY'));
    const badObject = JSON.parse(JSON.stringify(exampleInstallation()).replace('"extension":"none"', '"extension":"none","__proto__":{}'));
    assert.throws(() => planInstallation(badObject), errorCode('INVALID_PROPERTIES'));
});

test('malformed snapshots and ambiguous actual mappings fail closed', () => {
    const malformed = exampleUpgrade();
    delete malformed.snapshots[0].tables[0].fields;
    assert.throws(() => planInstallation(malformed), errorCode('INVALID_PROPERTIES'));

    const duplicate = exampleUpgrade();
    duplicate.previous.tables[0].fields[1].fieldId = duplicate.previous.tables[0].fields[0].fieldId;
    assert.throws(() => planInstallation(duplicate), errorCode('DUPLICATE_ACTUAL_ID'));

    const duplicateBase = exampleUpgrade();
    duplicateBase.packs.push(exampleInstallation().packs[1]);
    duplicateBase.topology.placements.push({ pack: 'it', base: 'team' });
    duplicateBase.topology.bases.push({ ...duplicateBase.topology.bases[0], key: 'team' });
    assert.throws(() => planInstallation(duplicateBase), errorCode('DUPLICATE_ACTUAL_ID'));

    const unselected = exampleUpgrade();
    unselected.snapshots[0].baseId = 'appSynthetic00002';
    assert.throws(() => planInstallation(unselected), errorCode('UNSELECTED_SNAPSHOT'));
});

test('unsupported schemas and options are rejected, and links require known targets and valid placement', () => {
    const unsupported = exampleInstallation();
    unsupported.packs[0].tables[0].fields[1].type = 'formula';
    assert.throws(() => planInstallation(unsupported), errorCode('UNSUPPORTED_TYPE'));

    const options = exampleInstallation();
    options.packs[0].tables[0].fields[1].options = {};
    assert.throws(() => planInstallation(options), errorCode('UNSUPPORTED_OPTIONS'));

    const brokenLink = exampleInstallation();
    brokenLink.packs[1].tables[0].fields[2].options.target.table = 'unknown';
    assert.throws(() => planInstallation(brokenLink), errorCode('UNKNOWN_LINK_TARGET'));

    const split = exampleInstallation('split');
    split.packs[1].tables[0].fields[2].options.crossBase = 'reject';
    hasBlocker(split, 'CROSS_BASE_LINK_UNSUPPORTED');
    assert.ok(!planInstallation(split).deliveryContracts.some(({ declaringField }) => declaringField.pack === 'it'));

    split.packs[1].tables[0].fields[2].options.crossBase = 'delivery';
    split.packs[1].forms = [{ key: 'workForm', name: 'Work Form', table: 'work', fields: ['request'] }];
    hasBlocker(split, 'FORM_FIELD_UNAVAILABLE');
});

test('managed number options and local link target IDs drift independently of field labels', () => {
    const input = exampleUpgrade();
    const desired = input.packs[0].tables[0];
    desired.fields.push(
        { key: 'hours', name: 'Hours', type: 'number', options: { precision: 2 } },
        { key: 'related', name: 'Related Requests', type: 'multipleRecordLinks',
            options: { target: { pack: 'core', table: 'requests' }, crossBase: 'reject' } },
    );
    const prior = input.previous.tables[0];
    prior.fields.push(
        { field: 'hours', fieldId: 'fldSynthetic00004', contract: { name: 'Hours', type: 'number', options: { precision: 2 } } },
        { field: 'related', fieldId: 'fldSynthetic00005', contract: { name: 'Old Name', type: 'multipleRecordLinks',
            options: { target: { pack: 'core', table: 'requests' } } } },
    );
    const table = input.snapshots[0].tables[0];
    table.fields.push(
        { id: 'fldSynthetic00004', name: 'Estimated Hours', type: 'number', options: { precision: 2 } },
        { id: 'fldSynthetic00005', name: 'Related', type: 'multipleRecordLinks', options: { linkedTableId: table.id } },
    );
    assert.deepEqual(planInstallation(input).blockers, []);
    const distinct = { id: 'tblSynthetic00002', name: 'Unrelated', primaryFieldId: 'fldSynthetic00006',
        fields: [{ id: 'fldSynthetic00006', name: 'Title', type: 'singleLineText' }] };
    input.snapshots[0].tables.push(distinct);
    table.fields[3].options.precision = 1;
    table.fields[4].options.linkedTableId = distinct.id;
    assert.deepEqual(planInstallation(input).blockers.map(({ code, field }) => [code, field]), [
        ['FIELD_CONTRACT_DRIFT', 'hours'],
        ['FIELD_CONTRACT_DRIFT', 'related'],
    ]);
});

test('fingerprint and plan remain deterministic across unordered inputs and reflect changed evidence', () => {
    const fresh = exampleInstallation();
    const sameFresh = structuredClone(fresh);
    sameFresh.packs.reverse();
    sameFresh.topology.placements.reverse();
    sameFresh.packs.forEach(({ tables }) => tables[0].fields.reverse());
    assert.deepEqual(planInstallation(fresh), planInstallation(sameFresh));

    const upgrade = exampleUpgrade();
    const sameUpgrade = structuredClone(upgrade);
    sameUpgrade.snapshots[0].tables[0].fields.reverse();
    sameUpgrade.previous.tables[0].fields.reverse();
    assert.deepEqual(planInstallation(upgrade), planInstallation(sameUpgrade));
    sameUpgrade.snapshots[0].tables[0].fields[0].name = 'Another Local Name';
    assert.notEqual(planInstallation(upgrade).fingerprint, planInstallation(sameUpgrade).fingerprint);

    const reorderedForm = exampleInstallation();
    reorderedForm.packs[0].forms[0].fields.reverse();
    assert.notEqual(planInstallation(fresh).fingerprint, planInstallation(reorderedForm).fingerprint);
});

test('planner and offline CLI enforce input bounds', async (t) => {
    const input = exampleInstallation();
    input.packs = Array.from({ length: 17 }, () => input.packs[0]);
    assert.throws(() => validateInstallationInput(input), errorCode('LIMIT_EXCEEDED'));

    const sparse = exampleInstallation();
    sparse.packs.length += 1;
    assert.throws(() => validateInstallationInput(sparse), errorCode('INVALID_ARRAY'));

    const directory = await mkdtemp(join(tmpdir(), 'axis-installation-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cliPath = fileURLToPath(new URL('../installation/cli.mjs', import.meta.url));
    const call = (...args) => spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
    const example = call('example', '--layout', 'split');
    assert.equal(example.status, 0, example.stderr);
    const path = join(directory, 'input.json');
    await writeFile(path, example.stdout);
    const planned = call('plan', '--input', path);
    assert.equal(planned.status, 0, planned.stderr);
    assert.equal(JSON.parse(planned.stdout).deliveryContracts.length, 2);
    assert.equal(call('plan', '--input', path, '--live').status, 1);

    await writeFile(path, Buffer.alloc(SNAPSHOT_LIMIT + 1, 32));
    const oversized = call('plan', '--input', path);
    assert.equal(oversized.status, 1);
    assert.match(oversized.stderr, /^INVALID_JSON_FILE/);
});
