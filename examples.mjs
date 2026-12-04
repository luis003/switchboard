export const equipmentConfig = {
    version: 1,
    revision: 'equipment-v1',
    tenantId: 'sample-library',
    installationId: 'facilities',
    requestTypes: [{
        key: 'equipment-repair',
        lanes: [
            {
                key: 'maintenance',
                enabled: true,
                teamKey: 'facilities',
                match: [],
                requiredFields: ['assetTag', 'room'],
                taskTemplates: ['inspect', 'repair'],
            },
            {
                key: 'electrical-safety',
                enabled: true,
                teamKey: 'safety',
                match: [
                    { field: 'assetCategory', op: 'equals', value: 'electrical' },
                    { field: 'isolated', op: 'notEquals', value: true },
                ],
                requiredFields: ['outageMinutes', 'isolated', 'breakerLabel'],
                taskTemplates: ['isolate'],
            },
        ],
    }],
};

export const equipmentRequest = {
    tenantId: 'sample-library',
    installationId: 'facilities',
    requestId: 'repair-1',
    typeKey: 'equipment-repair',
    fields: {
        assetTag: 'sample-kettle',
        assetCategory: 'electrical',
        room: 'sample-staff-room',
        isolated: false,
        outageMinutes: 0,
    },
};

export const workshopConfig = {
    version: 1,
    revision: 'workshop-v1',
    tenantId: 'sample-art-cooperative',
    installationId: 'education',
    requestTypes: [{
        key: 'workshop-proposal',
        lanes: [
            {
                key: 'program-review',
                enabled: true,
                teamKey: 'education',
                match: [],
                requiredFields: ['workshopTitle', 'participantCount'],
                taskTemplates: ['review-proposal'],
            },
            {
                key: 'access-review',
                enabled: true,
                teamKey: 'participant-support',
                match: [{ field: 'accessRequest', op: 'present' }],
                requiredFields: ['contactChannel'],
                taskTemplates: ['coordinate-access'],
            },
        ],
    }],
};

export const workshopRequest = {
    tenantId: 'sample-art-cooperative',
    installationId: 'education',
    requestId: 'workshop-1',
    typeKey: 'workshop-proposal',
    fields: {
        workshopTitle: 'Sample printmaking workshop',
        participantCount: 12,
        accessRequest: 'Step-free entrance',
        contactChannel: 'sample inbox',
    },
};
