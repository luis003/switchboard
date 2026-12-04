import { publishDraft } from './compiler.mjs';
import { planIntake } from '../planner.mjs';

export function exampleDraft() {
    return {
        version: 1, name: 'Shared operations', tenantId: 'sample-org', installationId: 'operations',
        tables: {
            workflows: [{ key: 'onboarding', enabled: true }, { key: 'equipment-repair', enabled: true }],
            teams: [{ key: 'it' }, { key: 'facilities' }],
            inputs: [
                { key: 'employee', name: 'Employee', type: 'singleLineText' },
                { key: 'location', name: 'Location', type: 'singleLineText' },
                { key: 'approved', name: 'Approved', type: 'checkbox' },
            ],
            lanes: [
                { key: 'accounts', workflowKey: 'onboarding', teamKey: 'it', enabled: true },
                { key: 'workspace', workflowKey: 'onboarding', teamKey: 'facilities', enabled: true },
                { key: 'repair', workflowKey: 'equipment-repair', teamKey: 'facilities', enabled: true },
            ],
            conditions: [{ key: 'repair-approved', laneKey: 'repair', fieldKey: 'approved', op: 'equals', value: true }],
            requirements: [
                { key: 'account-employee', laneKey: 'accounts', fieldKey: 'employee' },
                { key: 'workspace-location', laneKey: 'workspace', fieldKey: 'location' },
                { key: 'repair-location', laneKey: 'repair', fieldKey: 'location' },
            ],
            templates: [
                { key: 'provision-account', laneKey: 'accounts' },
                { key: 'prepare-desk', laneKey: 'workspace' },
                { key: 'inspect-equipment', laneKey: 'repair' },
            ],
        },
    };
}

export function runConfigurationDemo() {
    const draft = exampleDraft();
    const first = publishDraft(draft);
    const request = {
        tenantId: draft.tenantId, installationId: draft.installationId, requestId: 'new-starter-1',
        typeKey: 'onboarding', fields: { employee: 'Synthetic employee' },
    };
    const initial = planIntake(first.pack.config, request);
    const recheck = planIntake(first.pack.config, { ...request, fields: { ...request.fields, location: 'Room 2' } },
        initial.tasks.map(({ taskKey }) => taskKey));
    draft.tables.teams.push({ key: 'security' });
    draft.tables.lanes.push({ key: 'access', workflowKey: 'onboarding', teamKey: 'security', enabled: true });
    draft.tables.templates.push({ key: 'review-access', laneKey: 'access' });
    const second = publishDraft(draft);
    return {
        mode: 'synthetic-configuration-demo', firstRevision: first.pack.config.revision,
        nextRevision: second.pack.config.revision, initial, recheck,
        originalAfterDraftEdit: planIntake(first.pack.config, request),
        updated: planIntake(second.pack.config, request),
        otherWorkflow: planIntake(second.pack.config, {
            ...request, requestId: 'repair-1', typeKey: 'equipment-repair', fields: { approved: true, location: 'Room 2' },
        }),
    };
}
