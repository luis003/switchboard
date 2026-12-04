import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planIntake, validateConfig } from '../planner.mjs';
import { createAirtableReader } from '../airtable/client.mjs';
import { normalizeInputFields, PreviewError } from '../airtable/preview.mjs';
import { JSON_LIMIT, REPORT_LIMIT, SNAPSHOT_LIMIT, JsonFileError, encodeJson, readerErrorLines } from '../cli-support.mjs';
import { ConfigError, compileDraft } from './compiler.mjs';
import { configurationContract, bindConfiguration, captureDraft } from './airtable.mjs';
import { readJson, loadPublication, publishToDirectory, assertDraftArtifactSizes, StoreError } from './store.mjs';
import { exampleDraft, runConfigurationDemo } from './demo.mjs';

const COMMANDS = {
    demo: [], example: [], contract: [],
    validate: ['--draft'], publish: ['--draft', '--directory'], pack: ['--publication'],
    preview: ['--publication', '--request', '--existing?'],
    bind: ['--live', '--base', '--tenant', '--installation', '--binding?'],
    capture: ['--live', '--binding', '--name'],
};
class CliError extends Error {
    constructor(code) { super(code); this.code = code; }
}

function parse([command, ...args]) {
    if (!Object.hasOwn(COMMANDS, command)) throw new CliError('USAGE');
    const declarations = COMMANDS[command];
    const allowed = declarations.map((flag) => flag.replace(/\?$/, ''));
    const options = new Map();
    for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if (!allowed.includes(flag) || options.has(flag)) throw new CliError('USAGE');
        const value = flag === '--live' ? true : args[++i];
        if (!value || (typeof value === 'string' && value.startsWith('--'))) throw new CliError('USAGE');
        options.set(flag, value);
    }
    if (declarations.some((flag) => !flag.endsWith('?') && !options.has(flag))) throw new CliError('USAGE');
    return { command, options };
}

export async function runConfigurationCli(args, { env = process.env, readerFactory = createAirtableReader } = {}) {
    const { command, options } = parse(args);
    const get = (key) => options.get(`--${key}`);
    if (command === 'demo') return runConfigurationDemo();
    if (command === 'example') return exampleDraft();
    if (command === 'contract') return configurationContract();
    if (command === 'validate' || command === 'publish') {
        const draft = await readJson(get('draft'), JSON_LIMIT);
        if (command === 'publish') return publishToDirectory(draft, get('directory'));
        const pack = compileDraft(draft);
        assertDraftArtifactSizes(draft, pack);
        return { valid: true, revision: pack.config.revision, workflows: pack.config.requestTypes.length };
    }
    if (command === 'pack' || command === 'preview') {
        const { pack } = await loadPublication(get('publication'));
        if (command === 'pack') { encodeJson(pack); return pack; }
        const raw = await readJson(get('request'), SNAPSHOT_LIMIT);
        const request = { ...raw, fields: normalizeInputFields(pack.inputFields, raw?.fields) };
        const existing = get('existing') ? await readJson(get('existing'), SNAPSHOT_LIMIT) : [];
        return { mode: 'published-configuration-preview', plan: planIntake(pack.config, request, existing) };
    }

    const binding = get('binding') ? await readJson(get('binding'), JSON_LIMIT) : undefined;
    const scope = command === 'bind' ? { tenantId: get('tenant'), installationId: get('installation') } :
        { tenantId: binding?.tenantId, installationId: binding?.installationId };
    validateConfig({ version: 1, revision: 'scope-check', ...scope, requestTypes: [] });
    const token = env.INTAKEAXIS_AIRTABLE_TOKEN;
    if (!token?.trim()) throw new CliError('TOKEN_REQUIRED');
    const baseId = command === 'bind' ? get('base') : binding?.baseId;
    const reader = readerFactory({ token, baseId });
    if (command === 'bind') {
        return bindConfiguration({ schema: await reader.getSchema(), baseId, ...scope, previousBinding: binding });
    }
    const capture = await captureDraft({ reader, name: get('name'), ...scope, binding });
    assertDraftArtifactSizes(capture.draft, capture.pack);
    return capture.draft;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    try {
        const result = await runConfigurationCli(process.argv.slice(2));
        // Reports repeat task identity in explanations and task proposals, so they
        // need more space than the reusable source/pack artifacts checked above.
        process.stdout.write(encodeJson(result, REPORT_LIMIT));
    } catch (error) {
        const known = error instanceof ConfigError || error instanceof StoreError || error instanceof CliError ||
            error instanceof JsonFileError || error instanceof PreviewError;
        const lines = readerErrorLines(error) ?? [known ? error.code : 'CONFIGURATION_FAILED'];
        if (error instanceof ConfigError) lines.push(`PATH=${error.path}`);
        process.stderr.write(lines.join('\n') + '\n');
        process.exitCode = 1;
    }
}
