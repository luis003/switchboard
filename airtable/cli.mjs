import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAirtableReader } from './client.mjs';
import { bindSchema } from './schema.mjs';
import { equipmentPackUrl, runEquipmentDemo } from './fixtures.mjs';
import { packScope, PreviewError, previewRequest, validateBindingScope, validatePack } from './preview.mjs';
import { readJson, JsonFileError, readerErrorLines } from '../cli-support.mjs';
const FLAGS = {
    demo: [],
    contract: ['--pack'],
    preflight: ['--live', '--pack', '--base', '--binding'],
    preview: ['--live', '--pack', '--binding', '--record'],
};
const REQUIRED = {
    demo: [],
    contract: ['--pack'],
    preflight: ['--live', '--pack', '--base'],
    preview: ['--live', '--pack', '--binding', '--record'],
};

function parseArgs([command, ...args]) {
    if (!Object.hasOwn(FLAGS, command)) throw new PreviewError('USAGE');
    const options = new Map();
    for (let index = 0; index < args.length; index += 1) {
        const flag = args[index];
        if (!FLAGS[command].includes(flag) || options.has(flag)) throw new PreviewError('USAGE');
        const value = flag === '--live' ? true : args[++index];
        if (!value || (typeof value === 'string' && value.startsWith('--'))) throw new PreviewError('USAGE');
        options.set(flag, value);
    }
    if (!REQUIRED[command].every((flag) => options.has(flag))) throw new PreviewError('USAGE');
    return { command, options };
}

async function run([command, ...args]) {
    const { options } = parseArgs([command, ...args]);
    if (command === 'demo') return runEquipmentDemo(await readJson(equipmentPackUrl));

    const pack = await readJson(options.get('--pack'));
    if (command === 'contract') return validatePack(pack).contract;
    if (command === 'preflight') validatePack(pack);

    const binding = options.has('--binding') ? await readJson(options.get('--binding')) : undefined;
    const baseId = command === 'preview' ? binding?.baseId : options.get('--base');
    if (command === 'preflight' && options.has('--binding')) validateBindingScope(binding, pack.config, baseId);

    const token = process.env.INTAKEAXIS_AIRTABLE_TOKEN;
    if (!token?.trim()) throw new PreviewError('TOKEN_REQUIRED');
    const reader = createAirtableReader({ token, baseId });
    if (command === 'preview') {
        return previewRequest({ reader, pack, binding, recordId: options.get('--record') });
    }

    const schema = await reader.getSchema();
    const result = bindSchema({ schema, inputFields: pack.inputFields, ...packScope(pack), baseId, previousBinding: binding });
    if (!result.ok) process.exitCode = 1;
    return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    try {
        const result = await run(process.argv.slice(2));
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
        const known = error instanceof PreviewError || error instanceof JsonFileError;
        process.stderr.write((readerErrorLines(error) ?? [known ? error.code : 'AIRTABLE_READ_FAILED']).join('\n') + '\n');
        process.exitCode = 1;
    }
}
