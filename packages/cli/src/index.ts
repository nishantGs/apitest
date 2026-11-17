#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import YAML from 'yaml';
import {
  createCollection,
  findEnvironment,
  loadCollection,
  maskSecrets,
  parseCurl,
  parseEnvironment,
  runCollection,
  saveEnvironment,
  saveRequest,
  secretValues,
  serializeRequest,
  slugify,
  toJUnit,
  toJsonReport,
  type Environment,
  type RequestResult,
} from '@apitest/core';

const VERSION = '0.1.0';

// ---------- colors ----------
const useColor = process.stdout.isTTY && !process.env.NO_COLOR && !process.argv.includes('--no-color');
const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = {
  green: paint('32'),
  red: paint('31'),
  yellow: paint('33'),
  cyan: paint('36'),
  dim: paint('2'),
  bold: paint('1'),
};
const TICK = useColor ? '✓' : 'PASS';
const CROSS = useColor ? '✗' : 'FAIL';

class UsageError extends Error {}

const HELP = `apitest ${VERSION} - run API test collections

Usage:
  apitest run <collection-dir> [options]
  apitest init <dir> [--name <name>]
  apitest import-curl "<curl command>" [-o <file.yaml>] [--name <name>]

Run options:
  -e, --env <name>        Environment to use (from <collection>/environments)
      --env-file <path>   Load the environment from a YAML file instead
      --var <key=value>   Set a variable (repeatable, overrides the environment)
      --folder <path>     Only run requests in this folder
      --bail              Stop after the first failed request
      --delay <ms>        Wait between requests
  -r, --reporter <list>   cli, json, junit (comma separated; default: cli)
  -o, --out <dir>         Where to write json/junit reports (default: ./reports)
  -v, --verbose           Print response bodies of failed requests
      --no-color          Disable colors

Exit codes: 0 all passed, 1 test failures, 2 usage or config error

Variables: use {{name}} anywhere. Built-ins: {{$uuid}}, {{$timestamp}},
{{$isoTimestamp}}, {{$randomInt}}, {{$env.NAME}} (reads an OS environment variable).
`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (cmd === '-V' || cmd === '--version') {
    console.log(VERSION);
    return 0;
  }
  switch (cmd) {
    case 'run':
      return cmdRun(rest);
    case 'init':
      return cmdInit(rest);
    case 'import-curl':
      return cmdImportCurl(rest);
    default:
      throw new UsageError(`Unknown command "${cmd}". Run "apitest --help".`);
  }
}

// ---------- run ----------
async function cmdRun(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      env: { type: 'string', short: 'e' },
      'env-file': { type: 'string' },
      var: { type: 'string', multiple: true },
      folder: { type: 'string' },
      bail: { type: 'boolean' },
      delay: { type: 'string' },
      reporter: { type: 'string', short: 'r', multiple: true },
      out: { type: 'string', short: 'o' },
      verbose: { type: 'boolean', short: 'v' },
      'no-color': { type: 'boolean' },
    },
  });
  const dir = positionals[0];
  if (!dir) throw new UsageError('Missing collection folder. Usage: apitest run <collection-dir>');
  if (!existsSync(dir)) throw new UsageError(`Collection folder not found: ${dir}`);

  const overrides: Record<string, string> = {};
  for (const kv of values.var ?? []) {
    const eq = kv.indexOf('=');
    if (eq <= 0) throw new UsageError(`--var must look like key=value (got "${kv}")`);
    overrides[kv.slice(0, eq)] = kv.slice(eq + 1);
  }

  const reporters = new Set((values.reporter ?? ['cli']).flatMap((r) => r.split(',')).map((r) => r.trim()).filter(Boolean));
  for (const r of reporters) {
    if (!['cli', 'json', 'junit'].includes(r)) throw new UsageError(`Unknown reporter "${r}". Use cli, json or junit`);
  }
  const delayMs = values.delay ? Number(values.delay) : undefined;
  if (delayMs !== undefined && Number.isNaN(delayMs)) throw new UsageError('--delay must be a number of milliseconds');

  const collection = await loadCollection(dir);

  let environment: Environment | undefined;
  try {
    if (values['env-file']) {
      const raw = YAML.parse(await readFile(values['env-file'], 'utf8'));
      environment = parseEnvironment(raw, path.basename(values['env-file']).replace(/\.ya?ml$/, ''));
    } else {
      environment = findEnvironment(collection, values.env);
    }
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const secrets = secretValues(environment);
  const mask = (s: string) => maskSecrets(s, secrets);
  const showCli = reporters.has('cli');

  if (showCli) {
    console.log(`\n${c.bold('apitest')} ${c.dim('·')} ${collection.name}${environment ? c.dim(` · env: ${environment.name}`) : ''}\n`);
  }
  for (const e of collection.errors) {
    console.error(`${c.yellow('!')} Could not load ${e.path}: ${e.message}`);
  }

  const controller = new AbortController();
  process.once('SIGINT', () => {
    console.error(c.yellow('\nStopping...'));
    controller.abort();
  });

  let lastFolder: string | undefined;
  let summary;
  try {
    summary = await runCollection(collection, {
      environment,
      overrides,
      folder: values.folder,
      bail: values.bail,
      delayMs,
      signal: controller.signal,
      onResult: (r) => {
        if (!showCli) return;
        const folder = r.path?.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : '';
        if (folder !== lastFolder) {
          if (folder) console.log(`  ${c.cyan(folder)}`);
          lastFolder = folder;
        }
        printResult(r, folder ? '    ' : '  ', mask, values.verbose ?? false);
      },
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }

  const outDir = values.out ?? 'reports';
  const written: string[] = [];
  if (reporters.has('json') || reporters.has('junit')) await mkdir(outDir, { recursive: true });
  if (reporters.has('json')) {
    const f = path.join(outDir, 'report.json');
    await writeFile(f, toJsonReport(summary, secrets));
    written.push(f);
  }
  if (reporters.has('junit')) {
    const f = path.join(outDir, 'junit.xml');
    await writeFile(f, toJUnit(summary, secrets));
    written.push(f);
  }

  const t = summary.totals;
  const line = (label: string, failed: number, total: number) => {
    const parts = [c.green(`${total - failed} passed`)];
    if (failed) parts.push(c.red(`${failed} failed`));
    parts.push(`${total} total`);
    return `${label.padEnd(12)}${parts.join(', ')}`;
  };
  console.log('');
  console.log(line('Requests:', t.failedRequests, t.requests));
  console.log(line('Assertions:', t.failedAssertions, t.assertions));
  console.log(`${'Time:'.padEnd(12)}${summary.durationMs} ms`);
  if (written.length) console.log(`${'Reports:'.padEnd(12)}${written.join(', ')}`);
  if (controller.signal.aborted) console.log(c.yellow('Run was stopped before finishing.'));
  console.log('');

  return summary.passed && collection.errors.length === 0 && !controller.signal.aborted ? 0 : 1;
}

function printResult(r: RequestResult, indent: string, mask: (s: string) => string, verbose: boolean) {
  const icon = r.passed ? c.green(TICK) : c.red(CROSS);
  const method = c.bold(r.request.method.padEnd(6));
  if (r.error) {
    console.log(`${indent}${icon} ${method} ${r.name}  ${c.red(mask(r.error))}`);
    console.log(`${indent}    ${c.dim(mask(r.request.url))}`);
    return;
  }
  const res = r.response!;
  const statusColor = res.status < 300 ? c.green : res.status < 400 ? c.yellow : c.red;
  console.log(
    `${indent}${icon} ${method} ${r.name}  ${statusColor(`${res.status} ${res.statusText}`)}  ${c.dim(`${res.timeMs} ms · ${formatBytes(res.sizeBytes)}`)}`,
  );
  if (r.unresolved.length) {
    console.log(`${indent}    ${c.yellow('!')} ${c.yellow(`unresolved variables: ${r.unresolved.join(', ')}`)}`);
  }
  for (const a of r.assertions) {
    const mark = a.passed ? c.green(TICK) : c.red(CROSS);
    const text = mask(a.message);
    console.log(`${indent}    ${mark} ${a.passed ? c.dim(text) : text}`);
  }
  if (verbose && !r.passed) {
    const body = res.body.length > 2000 ? res.body.slice(0, 2000) + '\n...[truncated]' : res.body;
    console.log(c.dim(mask(body).replace(/^/gm, indent + '    | ')));
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---------- init ----------
async function cmdInit(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' }, 'no-color': { type: 'boolean' } },
  });
  const dir = positionals[0];
  if (!dir) throw new UsageError('Usage: apitest init <dir> [--name <name>]');
  const name = values.name ?? path.basename(path.resolve(dir));
  await createCollection(dir, name);
  await saveEnvironment(path.resolve(dir), {
    name: 'local',
    variables: { baseUrl: 'https://httpbin.org' },
  });
  const sample = path.join(path.resolve(dir), '01-example.yaml');
  if (!existsSync(sample)) {
    await saveRequest(path.resolve(dir), '01-example.yaml', {
      name: 'Example GET',
      method: 'GET',
      url: '{{baseUrl}}/get',
      params: { hello: 'world' },
      assert: [
        { target: 'status', op: 'equals', expected: 200 },
        { target: 'jsonpath', path: '$.args.hello', op: 'equals', expected: 'world' },
      ],
    });
  }
  console.log(`Created collection "${name}" in ${dir}`);
  console.log(`Run it with: apitest run ${dir} --env local`);
  return 0;
}

// ---------- import-curl ----------
async function cmdImportCurl(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { out: { type: 'string', short: 'o' }, name: { type: 'string' }, 'no-color': { type: 'boolean' } },
  });
  let command = positionals.join(' ');
  if (!command || command === '-') command = await readStdin();
  if (!command.trim()) throw new UsageError('Pass a cURL command as an argument or on stdin');
  let def;
  try {
    def = parseCurl(command, values.name ?? 'Imported request');
  } catch (err) {
    throw new UsageError(`Could not parse cURL: ${(err as Error).message}`);
  }
  if (values.out) {
    const out = values.out.endsWith('.yaml') || values.out.endsWith('.yml') ? values.out : path.join(values.out, `${slugify(def.name)}.yaml`);
    await saveRequest(path.dirname(path.resolve(out)), path.basename(out), def);
    console.log(`Saved ${out}`);
  } else {
    process.stdout.write(serializeRequest(def));
  }
  return 0;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    if (err instanceof UsageError || (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      console.error(`${c.red('Error:')} ${(err as Error).message}`);
    } else {
      console.error(`${c.red('Unexpected error:')}`, err);
    }
    process.exit(2);
  },
);
