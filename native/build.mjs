import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { nativeContract } from './schema.mjs';
import { resolveNativeConfiguration } from './config.mjs';
import { runNative } from './runtime.mjs';

export function buildNativeScript() {
    const source = readFileSync(new URL('../planner.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const planner = source.replace(/^export function (validateConfig|validateRequest|planIntake)\(/gm, 'function $1(');
    if (/^(?:import|export)\b/m.test(planner)) throw new Error('NATIVE_UNSUPPORTED_PLANNER_MODULE');
    const normalize = (fn) => fn.toString().replace(/\r\n/g, '\n');
    return [
        '// Switchboard for Airtable Automations. Generate changes in the source repository.',
        'const switchboardPlanner = (() => {',
        planner.trimEnd(),
        'return { validateConfig, planIntake };',
        '})();',
        normalize(resolveNativeConfiguration),
        normalize(runNative),
        `await runNative(base, output, ${JSON.stringify(nativeContract)}, switchboardPlanner, resolveNativeConfiguration, input.config());`,
        '',
    ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.stdout.write(buildNativeScript());
}
