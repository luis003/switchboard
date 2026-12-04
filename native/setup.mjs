import { encodeJson } from '../cli-support.mjs';
import { planInstallation } from '../installation/planner.mjs';
import { nativeInstallationInput, nativeSeedRecords } from './schema.mjs';

function setup(args) {
    if (args.length === 1 && args[0] === 'seed') return nativeSeedRecords();
    const [command, workspaceFlag, workspaceId, nameFlag, name] = args;
    if (command !== 'installation' || workspaceFlag !== '--workspace' ||
        (args.length !== 3 && (args.length !== 5 || nameFlag !== '--name'))) throw new Error('INVALID_ARGUMENT');
    const input = nativeInstallationInput({ workspaceId, name });
    const plan = planInstallation(input);
    if (plan.blockers.length) throw new Error('NATIVE_INSTALLATION_INVALID');
    return input;
}

try { process.stdout.write(encodeJson(setup(process.argv.slice(2)))); }
catch (error) {
    const code = error?.code ?? error?.message;
    process.stderr.write(typeof code === 'string' && /^[A-Z][A-Z_]{1,80}$/.test(code)
        ? `${code}\n` : 'NATIVE_SETUP_FAILED\n');
    process.exitCode = 1;
}
