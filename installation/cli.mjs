import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeJson, JsonFileError, readJson, REPORT_LIMIT, SNAPSHOT_LIMIT } from '../cli-support.mjs';
import { exampleInstallation, runInstallationDemo } from './examples.mjs';
import { InstallationError, planInstallation } from './planner.mjs';

/** Offline JSON CLI. A plan with blockers is emitted as a successful report. */
export async function runInstallationCli(args) {
    const [command, flag, value] = args;
    if (args.length === 1 && command === 'demo') return runInstallationDemo();
    if (command === 'example' &&
        (args.length === 1 || (args.length === 3 && flag === '--layout' && ['shared', 'split'].includes(value)))) {
        return exampleInstallation(value);
    }
    if (args.length === 3 && command === 'plan' && flag === '--input' && value && !value.startsWith('--')) {
        return planInstallation(await readJson(value, SNAPSHOT_LIMIT));
    }
    throw new InstallationError('USAGE', 'command');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    try {
        process.stdout.write(encodeJson(await runInstallationCli(process.argv.slice(2)), REPORT_LIMIT));
    } catch (error) {
        let output = 'INSTALLATION_PLAN_FAILED';
        if (error instanceof InstallationError) output = error.code + '\nPATH=' + error.path;
        if (error instanceof JsonFileError) output = error.code;
        process.stderr.write(output + '\n');
        process.exitCode = 1;
    }
}
