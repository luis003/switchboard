import { planInstallation } from './planner.mjs';

const workspaceId = 'wspSynthetic00000';
const baseId = 'appSynthetic00001';
const requestTable = 'tblSynthetic00001';
const titleField = 'fldSynthetic00001';
const detailsField = 'fldSynthetic00002';
const localField = 'fldSynthetic00003';

function teamPack(key, title, workField) {
    return {
        version: 1, key, revision: 1, placement: 'either', forms: [],
        tables: [{
            key: 'work', name: title, primaryField: 'title',
            fields: [
                { key: 'title', name: 'Title', type: 'singleLineText' },
                { key: workField, name: 'Team Notes', type: 'multilineText' },
                {
                    key: 'request', name: 'Intake Request', type: 'multipleRecordLinks',
                    options: { target: { pack: 'core', table: 'requests' }, crossBase: 'delivery' },
                },
            ],
        }],
    };
}

function corePack() {
    return {
        version: 1, key: 'core', revision: 1, placement: 'core',
        tables: [{
            key: 'requests', name: 'Requests', primaryField: 'title',
            fields: [
                { key: 'title', name: 'Title', type: 'singleLineText' },
                { key: 'details', name: 'Details', type: 'multilineText' },
            ],
        }],
        forms: [{ key: 'submitRequest', name: 'Submit a Request', table: 'requests', fields: ['title', 'details'] }],
    };
}

/** Return synthetic schema examples for shared and split layouts. These packs are independent of the routing engine. */
export function exampleInstallation(layout = 'shared') {
    if (layout !== 'shared' && layout !== 'split') throw new TypeError('Unknown example layout.');
    const split = layout === 'split';
    const bases = [{ key: 'intake', kind: 'new', name: 'Switchboard Intake', workspaceId }];
    if (split) {
        bases.push(
            { key: 'it', kind: 'new', name: 'Switchboard IT', workspaceId },
            { key: 'facilities', kind: 'new', name: 'Switchboard Facilities', workspaceId },
        );
    }
    return {
        version: 1,
        packs: [corePack(), teamPack('it', 'IT Work', 'diagnostics'), teamPack('facilities', 'Facilities Work', 'siteNotes')],
        topology: {
            version: 1, bases, extension: 'none',
            placements: [
                { pack: 'core', base: 'intake' },
                { pack: 'it', base: split ? 'it' : 'intake' },
                { pack: 'facilities', base: split ? 'facilities' : 'intake' },
            ],
        },
        snapshots: [],
    };
}

/** Synthetic evidence for upgrading an existing base with renamed and customer-owned fields. */
export function exampleUpgrade() {
    const pack = corePack();
    pack.revision = 2;
    pack.tables[0].fields.push({ key: 'contact', name: 'Contact', type: 'singleLineText' });
    return {
        version: 1, packs: [pack],
        topology: {
            version: 1, bases: [{ key: 'intake', kind: 'existing', baseId }],
            placements: [{ pack: 'core', base: 'intake' }], extension: 'none',
        },
        snapshots: [{
            version: 1, baseId,
            tables: [{
                id: requestTable, name: 'Our Request Queue', primaryFieldId: titleField,
                fields: [
                    { id: titleField, name: 'Short Summary', type: 'singleLineText' },
                    { id: detailsField, name: 'More Information', type: 'multilineText' },
                    { id: localField, name: 'Team Annotation', type: 'richText' },
                ],
            }],
        }],
        previous: {
            version: 1, packs: [{ key: 'core', revision: 1 }], bases: [{ key: 'intake', baseId }],
            tables: [{
                pack: 'core', table: 'requests', base: 'intake', tableId: requestTable, primaryField: 'title',
                fields: [
                    { field: 'title', fieldId: titleField, contract: { name: 'Title', type: 'singleLineText' } },
                    { field: 'details', fieldId: detailsField, contract: { name: 'Details', type: 'multilineText' } },
                ],
            }],
        },
    };
}

export function runInstallationDemo() {
    const upgrade = exampleUpgrade();
    const conflict = exampleUpgrade();
    conflict.packs[0].tables[0].fields[1].type = 'singleLineText';
    return {
        shared: planInstallation(exampleInstallation()),
        split: planInstallation(exampleInstallation('split')),
        upgrade: planInstallation(upgrade),
        migrationConflict: planInstallation(conflict),
    };
}
