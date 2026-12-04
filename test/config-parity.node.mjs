import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEquipmentFixture } from '../airtable/fixtures.mjs';
import { normalizeInputFields, packScope, previewRequest } from '../airtable/preview.mjs';
import { publishDraft } from '../config/compiler.mjs';
import { exampleDraft } from '../config/demo.mjs';
import { planIntake } from '../planner.mjs';

function publishedPack() {
    const draft = exampleDraft();
    draft.tables.conditions[0].op = 'notEquals';
    draft.tables.inputs.push({ key: 'outage', name: 'Outage minutes', type: 'number' });
    draft.tables.requirements.push({ key: 'repair-outage', laneKey: 'repair', fieldKey: 'outage' });
    return publishDraft(draft).pack;
}

function previewFixture(pack, fields) {
    const { reader, request, binding, recordId } = createEquipmentFixture(pack);
    const { requests } = binding.tables;
    request.fields = { [requests.fields.typeKey]: 'equipment-repair' };
    for (const [key, value] of Object.entries(fields)) {
        request.fields[requests.fields['input.' + key] ?? 'fldZ0000000000001'] = value;
    }
    // Return the supplied request snapshot as-is so unprojected cells can exercise the boundary.
    const listRecords = reader.listRecords;
    reader.listRecords = async (query) => query.tableId === requests.id ? [request] : listRecords(query);
    return { reader, binding, recordId, pack };
}

function offlinePlan(fixture, fields) {
    const { pack, recordId } = fixture;
    return planIntake(pack.config, {
        ...packScope(pack), requestId: recordId, typeKey: 'equipment-repair',
        fields: normalizeInputFields(pack.inputFields, fields),
    });
}

test('local and Airtable previews agree for omitted and explicitly typed checkboxes', async () => {
    const pack = publishedPack();
    for (const [checkbox, expectedStatus] of [
        [{}, 'ready'], [{ approved: false }, 'ready'], [{ approved: true }, 'unmatched'],
    ]) {
        const fields = { location: 'Test workshop', outage: 0, ...checkbox };
        const fixture = previewFixture(pack, fields);
        const local = offlinePlan(fixture, fields);
        const live = await previewRequest(fixture);
        assert.deepEqual(local, live.plan);
        assert.equal(local.lanes[0].status, expectedStatus);
    }
});

test('local and Airtable previews preserve omitted text and number fields as missing', async () => {
    const pack = publishedPack();
    const fields = {};
    const fixture = previewFixture(pack, fields);
    const local = offlinePlan(fixture, fields);
    assert.deepEqual(local, (await previewRequest(fixture)).plan);
    assert.equal(local.lanes[0].status, 'blocked');
    assert.deepEqual(new Set(local.lanes[0].missingFields), new Set(['location', 'outage']));
});

test('both previews reject mistyped comparisons and undeclared fields instead of routing them', async () => {
    const pack = publishedPack();
    for (const invalidFields of [{ approved: 'true' }, { outage: '0' }, { extra: true }]) {
        const fields = { location: 'Test workshop', outage: 0, ...invalidFields };
        const fixture = previewFixture(pack, fields);
        assert.throws(() => offlinePlan(fixture, fields), { code: 'INVALID_REQUEST' });
        await assert.rejects(previewRequest(fixture), { code: 'INVALID_REQUEST' });
    }
});

test('normalizer rejects non-JSON field maps without invoking properties', () => {
    const { inputFields } = publishedPack();
    const getter = Object.defineProperty({}, 'approved', {
        enumerable: true,
        get() { assert.fail('getter invoked'); },
    });
    for (const fields of [getter, [], null, Object.create({ approved: true }), { [Symbol('approved')]: true }]) {
        assert.throws(() => normalizeInputFields(inputFields, fields), { code: 'INVALID_REQUEST' });
    }
    const input = Object.assign(Object.create(null), { outage: 0 });
    const normalized = normalizeInputFields(inputFields, input);
    assert.equal(normalized.approved, false);
    assert.equal(normalized.outage, 0);
    assert.equal(Object.hasOwn(normalized, 'location'), false);
    assert.equal(Object.hasOwn(input, 'approved'), false);
});
