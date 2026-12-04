import { planIntake } from './planner.mjs';
import { equipmentConfig, equipmentRequest, workshopConfig, workshopRequest } from './examples.mjs';

const initialRepair = planIntake(equipmentConfig, equipmentRequest);
const updatedRepair = {
    ...equipmentRequest,
    fields: { ...equipmentRequest.fields, breakerLabel: 'Sample A1' },
};
const equipmentRecheck = planIntake(
    equipmentConfig,
    updatedRepair,
    initialRepair.tasks.map(({ taskKey }) => taskKey),
);

console.log(JSON.stringify({
    mode: 'local-simulation',
    initialRepair,
    equipmentRecheck,
    workshopProposal: planIntake(workshopConfig, workshopRequest),
}, null, 2));
