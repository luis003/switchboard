/** Resolve the current base schema and reconcile against a validated configuration row. */
export async function resolveNativeConfiguration(base, contract, validateConfig) {
    const fail = (code) => { throw new Error(code); };
    const sameKeys = (value, keys, optional = []) => value && typeof value === 'object' && !Array.isArray(value) &&
        keys.every((key) => Object.hasOwn(value, key)) &&
        Object.keys(value).every((key) => keys.includes(key) || optional.includes(key));
    const isId = (value, prefix) => typeof value === 'string' && value.length === 17 &&
        value.startsWith(prefix) && /^[A-Za-z0-9]+$/.test(value);
    const cleanText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max &&
        value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
    const tableIds = new Set();
    const inputTypes = { singleLineText: 'string', multilineText: 'string', number: 'number', checkbox: 'boolean' };
    const childStatuses = new Set(['queued', 'active', 'blocked', 'done']);
    const parentStatuses = new Set(['queued', 'active', 'blocked', 'complete']);

    if (!isId(base.id, 'app')) fail('NATIVE_INVALID_BASE');
    function probe(table, name) {
        try { return table.getField(name) ?? null; } catch { return null; }
    }
    const matches = (entry, name, type) => entry?.name === name && entry.type === type && isId(entry.id, 'fld');
    function field(table, name, type) {
        const entry = probe(table, name);
        if (!entry) fail('NATIVE_FIELD_MISSING');
        if (!matches(entry, name, type)) fail('NATIVE_FIELD_MISMATCH');
        return entry;
    }
    function resolve(spec, name = spec.name) {
        let table;
        try { table = base.getTable(name); } catch { fail('NATIVE_TABLE_MISSING'); }
        if (table?.name !== name || !isId(table.id, 'tbl') || tableIds.has(table.id)) fail('NATIVE_TABLE_MISMATCH');
        tableIds.add(table.id);
        const fields = Object.fromEntries(spec.fields.map(({ key, name, type }) => [key, field(table, name, type)]));
        return { table, fields };
    }
    function bindReciprocal(source, key, target, inverseKey) {
        const forward = source.fields[key];
        if (forward.options?.linkedTableId !== target.table.id) fail('NATIVE_LINK_TARGET_MISMATCH');
        const inverseId = forward.options.inverseLinkFieldId;
        if (!isId(inverseId, 'fld')) fail('NATIVE_INVERSE_LINK_MISSING');
        let inverse;
        try { inverse = target.table.getField(inverseId); } catch { fail('NATIVE_INVERSE_LINK_MISSING'); }
        if (inverse?.id !== inverseId || inverse.type !== 'multipleRecordLinks' ||
            inverse.options?.linkedTableId !== source.table.id || inverse.options.inverseLinkFieldId !== forward.id ||
            Object.values(target.fields).some(({ id }) => id === inverseId)) {
            fail('NATIVE_INVERSE_LINK_MISMATCH');
        }
        target.fields[inverseKey] = inverse;
    }
    async function rows(model, keys, limit, recordIds) {
        if (recordIds?.length === 0) return [];
        const requested = recordIds && new Set(recordIds);
        const fields = [...new Set(keys.map((key) => model.fields[key].id))];
        const result = await model.table.selectRecordsAsync({ fields, ...(recordIds ? { recordIds } : {}) });
        if (!Array.isArray(result.records) || result.records.length > limit) fail('NATIVE_RECORD_LIMIT');
        const ids = new Set();
        return result.records.map((row) => {
            if (!isId(row.id, 'rec') || ids.has(row.id) || (requested && !requested.has(row.id))) {
                fail('NATIVE_RECORD_ID_INVALID');
            }
            ids.add(row.id);
            const values = Object.fromEntries(keys.map((key) => [key, row.getCellValue(model.fields[key].id)]));
            return { id: row.id, ...values };
        });
    }
    function cells(model, values) {
        return Object.fromEntries(Object.entries(values).map(([key, value]) => [model.fields[key].id, value]));
    }
    function linkIds(value, limit) {
        if (value == null) return [];
        if (!Array.isArray(value) || value.length > limit) fail('NATIVE_BAD_RECORD_LINK');
        const ids = value.map((link) => link?.id);
        if (ids.some((id) => !isId(id, 'rec')) || new Set(ids).size !== ids.length) fail('NATIVE_BAD_RECORD_LINK');
        return ids;
    }
    function linkedId(value) {
        const [id] = linkIds(value, 1);
        if (!id) fail('NATIVE_BAD_RECORD_LINK');
        return id;
    }

    const configuration = resolve(contract.configuration);
    // Draft rows may sit beside the live one; exactly one approved routing row drives the engine.
    const approved = (await rows(configuration, ['key', 'approved', 'definition'], 50))
        .filter((entry) => entry.key === 'routing' && entry.approved === 'yes');
    if (approved.length !== 1) fail(approved.length ? 'NATIVE_CONFIG_AMBIGUOUS' : 'NATIVE_CONFIG_NOT_APPROVED');
    const [row] = approved;
    if (typeof row.definition !== 'string' || row.definition.length > 64000) fail('NATIVE_CONFIG_INVALID');
    let definition;
    try { definition = JSON.parse(row.definition); } catch { fail('NATIVE_CONFIG_INVALID'); }
    if (!sameKeys(definition, ['version', 'revision', 'inputFields', 'routes', 'requestTypes'], ['deadlines']) ||
        !Array.isArray(definition.inputFields) || definition.inputFields.length > 50 ||
        !Array.isArray(definition.routes) || definition.routes.length < 1 || definition.routes.length > 6) {
        fail('NATIVE_CONFIG_INVALID');
    }
    const config = {
        version: definition.version, revision: definition.revision, tenantId: base.id,
        installationId: 'native', requestTypes: definition.requestTypes,
    };
    let types;
    try { types = validateConfig(config); } catch { fail('NATIVE_CONFIG_INVALID'); }
    if (!types.size) fail('NATIVE_CONFIG_INVALID');
    const requests = resolve(contract.requests);
    const tasks = resolve(contract.tasks);
    bindReciprocal(tasks, 'request', requests, 'tasks');
    // Delay tracking turns on only when every timing field exists with its contract type. Otherwise the
    // script routes without timing and leaves customer fields that happen to share a name alone.
    const found = [[requests, contract.timing.requests], [tasks, contract.timing.tasks]]
        .flatMap(([model, specs]) => specs.map((spec) => ({ model, spec, entry: probe(model.table, spec.name) })));
    const timing = found.every(({ spec, entry }) => matches(entry, spec.name, spec.type));
    if (timing) for (const { model, spec, entry } of found) model.fields[spec.key] = entry;
    const deadlines = new Map();
    const deadlineValue = Object.hasOwn(definition, 'deadlines') ? definition.deadlines : {};
    if (!deadlineValue || typeof deadlineValue !== 'object' || Array.isArray(deadlineValue)) fail('NATIVE_CONFIG_DEADLINE_INVALID');
    for (const [typeKey, days] of Object.entries(deadlineValue)) {
        if (!types.has(typeKey) || !Number.isInteger(days) || days < 1 || days > 365) fail('NATIVE_CONFIG_DEADLINE_INVALID');
        deadlines.set(typeKey, days);
    }
    if (deadlines.size && !timing) fail('NATIVE_TIMING_FIELDS_MISSING');
    const routes = new Map();
    for (const route of definition.routes) {
        if (!sameKeys(route, ['teamKey', 'tableName']) || !cleanText(route.teamKey, 128) ||
            !cleanText(route.tableName, 128) || isId(route.tableName, 'tbl') || routes.has(route.teamKey)) {
            fail('NATIVE_CONFIG_ROUTE_INVALID');
        }
        const work = resolve(contract.work, route.tableName);
        bindReciprocal(work, 'task', tasks, `work.${route.teamKey}`);
        routes.set(route.teamKey, work);
    }
    const referencedInputs = new Set();
    const inputKeys = new Set();
    const inputNames = new Set([...contract.engineRequestKeys, ...(timing ? ['due'] : [])]
        .map((key) => requests.fields[key].name));
    const inputs = new Map();
    for (const input of definition.inputFields) {
        if (!sameKeys(input, ['key', 'name', 'type']) || !cleanText(input.key, 128) || !cleanText(input.name, 128) ||
            !Object.hasOwn(inputTypes, input.type) || isId(input.name, 'fld') ||
            inputKeys.has(input.key) || inputNames.has(input.name)) fail('NATIVE_CONFIG_INPUT_INVALID');
        inputKeys.add(input.key);
        inputNames.add(input.name);
        const projectionKey = `input.${input.key}`;
        requests.fields[projectionKey] = field(requests.table, input.name, input.type);
        inputs.set(input.key, { projectionKey, type: inputTypes[input.type] });
    }
    for (const { lanes } of types.values()) {
        let templates = 0;
        for (const lane of lanes) {
            if (!routes.has(lane.teamKey)) fail('NATIVE_CONFIG_ROUTE_MISSING');
            templates += lane.taskTemplates.length;
            for (const key of lane.requiredFields) referencedInputs.add(key);
            for (const predicate of lane.match) {
                referencedInputs.add(predicate.field);
                if (predicate.op !== 'present' && typeof predicate.value !== inputs.get(predicate.field)?.type) {
                    fail('NATIVE_CONFIG_PREDICATE_TYPE');
                }
            }
        }
        if (templates > 25) fail('NATIVE_CONFIG_TASK_LIMIT');
    }
    if ([...referencedInputs].some((key) => !inputs.has(key))) fail('NATIVE_CONFIG_INPUT_MISSING');
    return { fail, isId, rows, cells, linkIds, linkedId, config, types, requests, tasks, routes, inputs, childStatuses, parentStatuses,
        timing, deadlines };
}
