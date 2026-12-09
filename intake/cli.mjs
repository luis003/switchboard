import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { readJson } from '../cli-support.mjs';
import { buildIntakeKit, intakeFingerprint } from './build.mjs';
import { readLiveBase, syncIntakeSpec } from './sync.mjs';

const USAGE = `usage:
  node intake/cli.mjs sync --base <appId> --spec <spec.json> [--name <key> --display <name> --form <form link>]
      Reads Requests fields and the approved routing from the base (token in SWITCHBOARD_AIRTABLE_TOKEN)
      and creates or updates the spec. --name, --display and --form are required when the spec is new.
  node intake/cli.mjs build <spec.json> --out <dir> [--routing <definition.json>]
      Generates the Claude skill and custom GPT files. Existing output files are never overwritten.`;

function parseFlags(rest, allowed) {
    const flags = {};
    for (let index = 0; index < rest.length; index += 2) {
        const flag = rest[index];
        if (!allowed.includes(flag) || !rest[index + 1] || rest[index + 1].startsWith('--') || flags[flag]) throw new Error('INVALID_ARGUMENT');
        flags[flag] = rest[index + 1];
    }
    return flags;
}

async function exists(path) {
    try { await readFile(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function sync(rest) {
    const flags = parseFlags(rest, ['--base', '--spec', '--name', '--display', '--form']);
    if (!flags['--base'] || !flags['--spec']) throw new Error('INVALID_ARGUMENT');
    const specPath = resolve(flags['--spec']);
    const previous = await exists(specPath) ? await readJson(specPath) : null;
    const { table, routing, timing } = await readLiveBase({ token: process.env.SWITCHBOARD_AIRTABLE_TOKEN, baseId: flags['--base'] });
    const result = syncIntakeSpec({
        previous, table, routing, timing,
        defaults: { name: flags['--name'], displayName: flags['--display'], formUrl: flags['--form'] },
    });
    const before = previous ? intakeFingerprint(previous) : null;
    if (before === result.fingerprint && !result.changes.length) {
        process.stdout.write(`up to date (fields version ${result.fingerprint})\n`);
        return;
    }
    await writeFile(specPath, `${JSON.stringify(result.spec, null, 2)}\n`);
    const lines = [`fields version ${before ?? 'new'} -> ${result.fingerprint}`, ...result.changes.map((change) => `- ${change}`)];
    if (result.skipped.length) lines.push('not collectable by chat:', ...result.skipped.map(({ name, reason }) => `- ${name}: ${reason}`));
    lines.push('Next: review the spec, then build and re-share the kit. Check one prefilled link opens with every field filled in.');
    process.stdout.write(`${lines.join('\n')}\n`);
}

async function build(rest) {
    const [specPath, ...tail] = rest;
    const flags = parseFlags(tail, ['--out', '--routing']);
    if (!specPath || specPath.startsWith('--') || !flags['--out']) throw new Error('INVALID_ARGUMENT');
    const spec = await readJson(specPath);
    const routing = flags['--routing'] ? await readJson(flags['--routing']) : undefined;
    const files = buildIntakeKit(spec, routing);
    const out = resolve(flags['--out']);
    for (const [path, content] of Object.entries(files)) {
        const target = join(out, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, { flag: 'wx' });
    }
    process.stdout.write(`${Object.keys(files).join('\n')}\nfields version ${intakeFingerprint(spec)}\n`);
}

async function main([command, ...rest]) {
    if (command === 'sync') return sync(rest);
    if (command === 'build') return build(rest);
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error) => {
    // Codes and field names only: never upstream bodies, tokens or request content.
    const code = error?.code ?? error?.message;
    const known = typeof code === 'string' && /^[A-Z][A-Z_]{1,80}$/.test(code);
    process.stderr.write(known ? `${code}${error.detail ? ` (${error.detail})` : ''}\n`
        : error?.code === 'EEXIST' ? 'OUTPUT_EXISTS\n' : 'INTAKE_FAILED\n');
    process.exitCode = 1;
});
