import { encodeJson, readJson, readerErrorLines } from '../cli-support.mjs';
import { createRoutingClient } from './client.mjs';
import { runRouting } from './run.mjs';
import { fail } from './schema.mjs';

async function main([command, ...args]) {
    if (command !== 'run') fail('INVALID_COMMAND');
    const flags = new Map();
    for (let index = 0; index < args.length; index++) {
        const flag = args[index];
        if (!['--live', '--input', '--state'].includes(flag) || flags.has(flag)) fail('INVALID_ARGUMENT');
        const value = flag === '--live' ? true : args[++index];
        if (!value || (typeof value === 'string' && value.startsWith('--'))) fail('INVALID_ARGUMENT');
        flags.set(flag, value);
    }
    if (flags.size !== 3) fail('LIVE_INPUT_AND_STATE_REQUIRED');
    const input = await readJson(flags.get('--input'));
    const client = createRoutingClient({ token: process.env.SWITCHBOARD_AIRTABLE_TOKEN });
    const result = await runRouting(input, { client, stateDirectory: flags.get('--state') });
    process.stdout.write(encodeJson(result));
}

try { await main(process.argv.slice(2)); }
catch (error) {
    const code = error?.code;
    const lines = readerErrorLines(error) ?? (typeof code === 'string' && /^[A-Z][A-Z_]{1,80}$/.test(code)
        ? [code] : ['ROUTING_FAILED']);
    process.stderr.write(lines.join('\n') + '\n');
    process.exitCode = 1;
}
