import { readJson, encodeJson, SNAPSHOT_LIMIT, REPORT_LIMIT } from '../cli-support.mjs';
import { createInstallationClient } from './live-client.mjs';
import { applyInstallation, captureInstallation } from './apply.mjs';
import { planInstallation } from './planner.mjs';

async function main(args) {
    const [command, ...rest] = args;
    if (!['capture', 'apply'].includes(command)) throw new Error('INVALID_COMMAND');
    const flags = new Map();
    for (let index = 0; index < rest.length; index++) {
        const name = rest[index];
        if (!['--live', '--input', '--fingerprint', '--state'].includes(name) || flags.has(name)) throw new Error('INVALID_ARGUMENT');
        if (name === '--live') flags.set(name, true);
        else {
            const value = rest[++index];
            if (!value || value.startsWith('--')) throw new Error('INVALID_ARGUMENT');
            flags.set(name, value);
        }
    }
    if (!flags.has('--live') || !flags.has('--input')) throw new Error('LIVE_INPUT_REQUIRED');
    if (command === 'capture' && (flags.has('--state') || flags.has('--fingerprint'))) throw new Error('INVALID_ARGUMENT');
    if (command === 'apply' && (!flags.has('--state') || !flags.has('--fingerprint'))) throw new Error('APPROVED_PLAN_REQUIRED');
    const input = await readJson(flags.get('--input'), SNAPSHOT_LIMIT);
    if (command === 'apply') planInstallation(input);
    const client = createInstallationClient({ token: process.env.SWITCHBOARD_AIRTABLE_TOKEN });
    const output = command === 'capture' ? await captureInstallation(input, client) : await applyInstallation({
        input, client, expectedFingerprint: flags.get('--fingerprint'), stateDirectory: flags.get('--state'),
    });
    process.stdout.write(encodeJson(output, REPORT_LIMIT));
}

try { await main(process.argv.slice(2)); }
catch (error) {
    // Never print upstream bodies, user input, credential values or network errors.
    const code = error.code ?? error.issue?.code ?? error.message;
    process.stderr.write(typeof code === 'string' && /^[A-Z][A-Z_]{1,80}$/.test(code) ? `${code}\n` : 'INSTALLATION_FAILED\n');
    process.exitCode = 1;
}
