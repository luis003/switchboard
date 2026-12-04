import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planIntake } from '../planner.mjs';
import { equipmentConfig, equipmentRequest, workshopConfig, workshopRequest } from '../examples.mjs';

const completeRepair = {
    ...equipmentRequest,
    fields: { ...equipmentRequest.fields, breakerLabel: 'Sample A1' },
};

test('plans all eligible workshop lanes and emits stable explanations', () => {
    const plan = planIntake(workshopConfig, workshopRequest);
    assert.equal(plan.configRevision, workshopConfig.revision);
    assert.deepEqual(plan.tasks.map(({ templateKey }) => templateKey), [
        'review-proposal', 'coordinate-access',
    ]);
    assert.deepEqual(plan.lanes.map(({ status }) => status), ['ready', 'ready']);
    assert.deepEqual(plan.lanes[0].plannedTaskKeys, [plan.tasks[0].taskKey]);
});

test('blocks only the lane missing input and treats zero and false as present', () => {
    const plan = planIntake(equipmentConfig, equipmentRequest);
    assert.deepEqual(plan.tasks.map(({ templateKey }) => templateKey), ['inspect', 'repair']);
    assert.deepEqual(plan.lanes[1], {
        laneKey: 'electrical-safety',
        teamKey: 'safety',
        status: 'blocked',
        missingFields: ['breakerLabel'],
    });
});

test('recheck creates new eligible tasks and keeps identities across revisions', () => {
    const initial = planIntake(equipmentConfig, equipmentRequest);
    const existing = initial.tasks.map(({ taskKey }) => taskKey);
    const config = { ...equipmentConfig, revision: 'equipment-v2' };
    const recheck = planIntake(config, completeRepair, existing);
    assert.deepEqual(recheck.tasks.map(({ templateKey }) => templateKey), ['isolate']);
    assert.equal(recheck.configRevision, 'equipment-v2');
    assert.deepEqual(recheck.lanes[0].existingTaskKeys, existing);
    assert.deepEqual(planIntake(config, completeRepair, [...existing, recheck.tasks[0].taskKey]).tasks, []);
});

test('requires conjunction and rejects absent or blank fields for notEquals', () => {
    for (const isolated of [undefined, '  ', true]) {
        const fields = { ...completeRepair.fields };
        if (isolated === undefined) delete fields.isolated;
        else fields.isolated = isolated;
        const plan = planIntake(equipmentConfig, { ...completeRepair, fields });
        assert.deepEqual(plan.lanes[1].unmatched, [{ field: 'isolated', op: 'notEquals' }]);
    }
    const fields = { ...completeRepair.fields, assetCategory: 'manual' };
    assert.deepEqual(
        planIntake(equipmentConfig, { ...completeRepair, fields }).lanes[1].unmatched,
        [{ field: 'assetCategory', op: 'equals' }],
    );
});

test('fences requests and existing keys to the same tenant, installation, and request', () => {
    const existing = planIntake(workshopConfig, workshopRequest).tasks[0].taskKey;
    assert.throws(() => planIntake(equipmentConfig, workshopRequest), /tenant and installation/);
    assert.throws(() => planIntake(equipmentConfig, { ...equipmentRequest, installationId: 'other' }), /tenant and installation/);
    for (const foreignIndex of [0, 1, 2]) {
        const tuple = JSON.parse(existing);
        tuple[foreignIndex] = 'other';
        assert.throws(
            () => planIntake(workshopConfig, workshopRequest, [JSON.stringify(tuple)]),
            /different tenant, installation, or request/,
        );
    }
    assert.throws(() => planIntake(workshopConfig, workshopRequest, [' { } ']), /canonical task key/);
});

test('rejects unsupported versions, request types, malformed fields and sparse arrays', () => {
    assert.throws(() => planIntake(null, equipmentRequest), /config: expected an object/);
    assert.throws(() => planIntake({ ...equipmentConfig, version: 2 }, equipmentRequest), /unsupported version/);
    assert.throws(() => planIntake(equipmentConfig, { ...equipmentRequest, typeKey: 'unknown' }), /unknown request type/);
    assert.throws(() => planIntake(equipmentConfig, { ...equipmentRequest, fields: { x: null } }), /expected a boolean/);
    assert.throws(() => planIntake(equipmentConfig, { ...equipmentRequest, fields: { x: Infinity } }), /finite number/);
    assert.throws(() => planIntake(equipmentConfig, { ...equipmentRequest, fields: { x: 'a'.repeat(4097) } }), /4096/);
    assert.throws(() => planIntake({ ...equipmentConfig, requestTypes: Array(1) }, equipmentRequest), /expected an object/);
    assert.throws(() => planIntake(equipmentConfig, equipmentRequest, null), /expected an array/);
});

test('validates disabled lanes completely and skips a valid disabled lane', () => {
    const config = structuredClone(equipmentConfig);
    const lane = config.requestTypes[0].lanes[1];
    lane.enabled = false;
    assert.equal(planIntake(config, completeRepair).lanes[1].status, 'disabled');
    lane.match[0].op = 'contains';
    assert.throws(() => planIntake(config, completeRepair), /unsupported predicate/);
    lane.match[0].op = 'equals';
    lane.enabled = 'false';
    assert.throws(() => planIntake(config, completeRepair), /expected a boolean/);
});

test('rejects duplicate request type, lane, required-field, and template keys', () => {
    const config = structuredClone(equipmentConfig);
    const { lanes } = config.requestTypes[0];
    config.requestTypes.push({ ...config.requestTypes[0] });
    assert.throws(() => planIntake(config, equipmentRequest), /requestTypes\[1\]\.key: duplicate/);
    config.requestTypes.pop();
    lanes.push({ ...lanes[0] });
    assert.throws(() => planIntake(config, equipmentRequest), /lanes\[2\]\.key: duplicate/);
    lanes.pop();
    lanes[0].requiredFields.push(lanes[0].requiredFields[0]);
    assert.throws(() => planIntake(config, equipmentRequest), /requiredFields\[2\]: duplicate/);
    lanes[0].requiredFields.pop();
    lanes[0].taskTemplates.push(lanes[0].taskTemplates[0]);
    assert.throws(() => planIntake(config, equipmentRequest), /taskTemplates\[2\]: duplicate/);
});

test('task keys are deterministic without delimiter collisions', () => {
    const config = structuredClone(equipmentConfig);
    const lane = config.requestTypes[0].lanes[0];
    lane.key = 'repair:sample';
    lane.taskTemplates = ['inspect'];
    const first = planIntake(config, equipmentRequest);
    assert.deepEqual(planIntake(config, equipmentRequest), first);

    lane.key = 'repair';
    lane.taskTemplates = ['sample:inspect'];
    const second = planIntake(config, equipmentRequest);
    assert.notEqual(first.tasks[0].taskKey, second.tasks[0].taskKey);
});

test('leaves customer fields untouched and emits no field values', () => {
    const config = structuredClone(equipmentConfig);
    const request = structuredClone(equipmentRequest);
    request.fields.customerExtra = 'synthetic customer field';
    const before = structuredClone({ config, request });
    Object.freeze(request.fields);
    Object.freeze(request);
    const plan = planIntake(config, request);
    assert.deepEqual({ config, request }, before);
    assert.equal(JSON.stringify(plan).includes('synthetic customer field'), false);
    assert.equal(JSON.stringify(plan).includes(request.fields.assetTag), false);
});

test('considers only own fields and matches typed equality', () => {
    const config = structuredClone(workshopConfig);
    const lane = config.requestTypes[0].lanes[0];
    lane.requiredFields.push('toString');
    assert.deepEqual(planIntake(config, workshopRequest).lanes[0].missingFields, ['toString']);

    lane.requiredFields.pop();
    lane.match.push({ field: 'participantCount', op: 'equals', value: '12' });
    assert.equal(planIntake(config, workshopRequest).lanes[0].status, 'unmatched');
});

test('rejects blank comparison operands for both comparison operators', () => {
    for (const op of ['equals', 'notEquals']) {
        for (const value of ['', '  ']) {
            const config = structuredClone(workshopConfig);
            config.requestTypes[0].lanes[0].match = [{ field: 'workshopTitle', op, value }];
            assert.throws(() => planIntake(config, workshopRequest), /comparison value cannot be blank/);
        }
    }
});
