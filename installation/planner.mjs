import { createHash } from 'node:crypto';
import { canonicalStringify } from '../config/compiler.mjs';
import { foldedName, installationLimits, tableKey, validateInstallationInput } from './schema.mjs';

export { InstallationError, validateInstallationInput } from './schema.mjs';

const CAPABILITIES = Object.freeze({
    schemaExecution: false,
    runtimeReady: false,
    crossBaseDeliveryExecution: false,
    nativeFormProvisioning: false,
    marketplaceExtensionRequired: false,
});

function by(items, getKey) {
    return new Map(items.map((item) => [getKey(item), item]));
}

function identity(table) {
    return tableKey(table.pack, table.table);
}

function effectiveContract(field) {
    const { name, type, options } = field;
    if (!options) return { name, type };
    if (type === 'number') return { name, type, options };
    return { name, type, options: { target: options.target } };
}

function sameTypeAndOptions(left, right) {
    return left.type === right.type && canonicalStringify(left.options ?? null) === canonicalStringify(right.options ?? null);
}

function actualFieldMatches(actual, contract, bindings) {
    if (actual.type !== contract.type) return false;
    if (actual.type === 'multipleRecordLinks') {
        return actual.options.linkedTableId === bindings.get(identity(contract.options.target))?.tableId;
    }
    return sameTypeAndOptions(actual, contract);
}

function reconcileField({ scope, field, contract, previous, actual, bindings, primary, block }) {
    const bound = previous?.fields.find((entry) => entry.field === field);
    if (!bound) {
        if (actual?.fields.some((entry) => foldedName(entry.name) === foldedName(contract.name))) {
            block('FIELD_NAME_COLLISION', { ...scope, field });
            return null;
        }
        return { kind: 'createField', ...scope, field, contract };
    }
    const current = actual.fields.find((entry) => entry.id === bound.fieldId);
    if (!current) {
        block('FIELD_BINDING_MISSING', { ...scope, field, fieldId: bound.fieldId });
        return null;
    }
    if (primary && actual.primaryFieldId !== current.id) {
        block('PRIMARY_FIELD_DRIFT', { ...scope, field, fieldId: current.id });
        return null;
    }
    if (!sameTypeAndOptions(bound.contract, contract) || (primary && bound.contract.name !== contract.name)) {
        block('FIELD_MIGRATION_REQUIRED', { ...scope, field, fieldId: current.id });
        return null;
    }
    if (!actualFieldMatches(current, contract, bindings)) {
        block('FIELD_CONTRACT_DRIFT', { ...scope, field, fieldId: current.id });
        return null;
    }
    return { kind: 'keepField', ...scope, field, fieldId: current.id, actualName: current.name, contract };
}

function checkProjectedCapacity(plan, input, block) {
    const bases = new Map(input.topology.bases.map((base) => [base.key, new Map()]));
    const logical = new Map();
    for (const base of input.topology.bases) {
        const snapshot = input.snapshots.find((entry) => entry.baseId === base.baseId);
        for (const table of snapshot?.tables ?? []) bases.get(base.key).set(table.id, table.fields.length);
    }
    for (const operation of plan.operations) {
        if (operation.kind === 'keepTable') logical.set(identity(operation), { base: operation.base, id: operation.tableId });
        if (operation.kind === 'createTable') {
            const id = identity(operation);
            logical.set(id, { base: operation.base, id });
            bases.get(operation.base).set(id, 1);
        }
    }
    function add(reference) {
        if (!reference) return; // An existing schema blocker already prevents application.
        const tables = bases.get(reference.base);
        tables.set(reference.id, tables.get(reference.id) + 1);
    }
    for (const operation of plan.operations) {
        if (operation.kind !== 'createField') continue;
        add(logical.get(identity(operation)));
        // Airtable adds an inverse field when creating a local linked-record field.
        if (operation.contract.type === 'multipleRecordLinks') add(logical.get(identity(operation.contract.options.target)));
    }
    let totalTables = 0;
    let totalFields = 0;
    for (const [base, tables] of bases) {
        totalTables += tables.size;
        for (const count of tables.values()) totalFields += count;
        if (tables.size > installationLimits.snapshotTables || [...tables.values()].some((count) => count > installationLimits.snapshotFields)) {
            block('PROJECTED_SCHEMA_LIMIT', { base });
        }
    }
    if (totalTables > installationLimits.totalTables || totalFields > installationLimits.totalFields) block('PROJECTED_SCHEMA_LIMIT', { scope: 'installation' });
}

/**
 * Compare desired packs against supplied snapshots and previously installed IDs.
 * Operations are ordered by dependency. Any blocker makes the entire plan ineligible
 * for application. New objects carry logical keys until an executor obtains IDs.
 */
export function planInstallation(request) {
    const input = validateInstallationInput(request);
    const { packs, topology, snapshots, previous } = input;
    const plan = {
        version: 1,
        mode: 'installation-plan',
        fingerprint: createHash('sha256').update(canonicalStringify(input)).digest('hex'),
        sources: {
            inputVersion: input.version,
            topologyVersion: topology.version,
            packs: packs.map(({ key, revision, version }) => ({ key, revision, version })),
            previousPacks: previous?.packs ?? [],
        },
        operations: [],
        blockers: [],
        manualSteps: [],
        deliveryContracts: [],
        capabilities: CAPABILITIES,
    };
    const block = (code, scope) => plan.blockers.push({ code, ...scope });
    const slots = by(topology.bases, (base) => base.key);
    const placements = by(topology.placements, (entry) => entry.pack);
    const snapshotsById = by(snapshots, (snapshot) => snapshot.baseId);
    const bindings = by(previous?.tables ?? [], identity);
    const oldBases = by(previous?.bases ?? [], (base) => base.key);
    const desired = new Map();
    const usableBases = new Map();
    const fieldOperations = [];

    for (const prior of previous?.bases ?? []) {
        const target = slots.get(prior.key);
        if (target?.kind !== 'existing' || target.baseId !== prior.baseId) {
            block('BASE_BINDING_CHANGED', { base: prior.key, baseId: prior.baseId });
        }
    }
    for (const target of topology.bases) {
        const { key: base } = target;
        const old = oldBases.get(base);
        if (old && (target.kind !== 'existing' || target.baseId !== old.baseId)) continue;
        if (target.kind === 'new') {
            plan.operations.push({ kind: 'createBase', base, name: target.name, workspaceId: target.workspaceId });
            usableBases.set(base, []);
            continue;
        }
        const snapshot = snapshotsById.get(target.baseId);
        if (!snapshot) {
            block('SNAPSHOT_REQUIRED', { base, baseId: target.baseId });
            continue;
        }
        plan.operations.push({ kind: 'useBase', base, baseId: target.baseId });
        usableBases.set(base, snapshot.tables);
    }

    const versions = by(packs, (pack) => pack.key);
    for (const prior of previous?.packs ?? []) {
        const target = versions.get(prior.key);
        if (!target) block('PACK_REMOVAL_REQUIRES_MIGRATION', { pack: prior.key });
        else if (target.revision < prior.revision) block('PACK_DOWNGRADE', { pack: prior.key });
    }

    for (const pack of packs) {
        const { base } = placements.get(pack.key);
        for (const table of pack.tables) {
            const scope = { pack: pack.key, table: table.key, base };
            desired.set(identity(scope), { scope, table, unavailableFields: new Set() });
        }
    }
    for (const prior of previous?.tables ?? []) {
        if (versions.has(prior.pack) && !desired.has(identity(prior))) {
            block('TABLE_REMOVAL_REQUIRES_MIGRATION', { pack: prior.pack, table: prior.table, base: prior.base });
        }
    }

    for (const [logicalTable, { scope, table, unavailableFields }] of desired) {
        const { base } = scope;
        const prior = bindings.get(logicalTable);
        const liveTables = usableBases.get(base);
        if (prior && prior.base !== base) {
            block('TABLE_MOVE_REQUIRES_MIGRATION', { ...scope, previousBase: prior.base });
        }

        // Resolve field placement even when an unrelated schema blocker prevents reconciliation.
        const concrete = new Map();
        for (const field of table.fields) {
            if (field.type === 'multipleRecordLinks') {
                const target = desired.get(identity(field.options.target)).scope;
                if (target.base !== base) {
                    unavailableFields.add(field.key);
                    if (field.options.crossBase === 'delivery') {
                        plan.deliveryContracts.push({
                            kind: 'crossBaseReference', version: 1, declaringField: { ...scope, field: field.key },
                            referencedTable: target, execution: 'unavailable',
                        });
                    } else {
                        block('CROSS_BASE_LINK_UNSUPPORTED', { ...scope, field: field.key, target });
                    }
                    continue;
                }
            }
            concrete.set(field.key, effectiveContract(field));
        }

        if (!liveTables || (prior && prior.base !== base)) continue;
        const actual = prior && liveTables.find((candidate) => candidate.id === prior.tableId);
        if (prior && !actual) {
            block('TABLE_BINDING_MISSING', { ...scope, tableId: prior.tableId });
            continue;
        }
        if (prior && prior.primaryField !== table.primaryField) {
            block('PRIMARY_FIELD_MIGRATION_REQUIRED', { ...scope, tableId: prior.tableId });
            continue;
        }
        if (!prior && liveTables.some((candidate) => foldedName(candidate.name) === foldedName(table.name))) {
            block('TABLE_NAME_COLLISION', scope);
            continue;
        }

        if (prior) {
            plan.operations.push({ kind: 'keepTable', ...scope, tableId: prior.tableId, actualName: actual.name });
            for (const bound of prior.fields) {
                if (!concrete.has(bound.field)) {
                    block('FIELD_REMOVAL_REQUIRES_MIGRATION', { ...scope, field: bound.field, fieldId: bound.fieldId });
                }
            }
        } else {
            plan.operations.push({
                kind: 'createTable', ...scope, name: table.name,
                primaryField: { field: table.primaryField, contract: concrete.get(table.primaryField) },
            });
        }

        for (const [field, contract] of concrete) {
            const primary = table.primaryField === field;
            if (!prior && primary) continue;
            const operation = reconcileField({ scope, field, contract, previous: prior, actual, bindings, primary, block });
            if (operation) fieldOperations.push(operation);
        }
    }
    // Create all tables and regular fields before adding links that target those tables.
    plan.operations.push(...fieldOperations.filter(({ contract }) => contract.type !== 'multipleRecordLinks'));
    plan.operations.push(...fieldOperations.filter(({ contract }) => contract.type === 'multipleRecordLinks'));

    for (const pack of packs) {
        for (const form of pack.forms) {
            const { scope, unavailableFields } = desired.get(tableKey(pack.key, form.table));
            if (form.fields.some((field) => unavailableFields.has(field))) {
                block('FORM_FIELD_UNAVAILABLE', { ...scope, form: form.key });
                continue;
            }
            plan.manualSteps.push({
                kind: 'configureNativeForm', ...scope, form: form.key, name: form.name, fields: form.fields,
            });
        }
    }
    if (topology.extension === 'marketplace') {
        plan.manualSteps.push({ kind: 'installMarketplaceExtension', optional: true });
    }
    checkProjectedCapacity(plan, input, block);
    return plan;
}
