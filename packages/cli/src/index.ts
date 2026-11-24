#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import YAML from 'yaml';
import {
  addEnvironments,
  checkShared,
  countItems,
  createCollection,
  IMPORT_FORMATS_HELP,
  parseImport,
  writeImportedCollection,
  updateImportedCollection,
  writeSampleCollection,
  type ImportResult,
  findEnvironment,
  loadCollection,
  maskSecrets,
  parseCurl,
  parseEnvironment,
  runCollection,
  saveEnvironment,
  saveRequest,
  saveResponseBodies,
  secretValues,
  serializeRequest,
  slugify,
  toJUnit,
  toJsonReport,
  toHtmlReport,
  loadDataFile,
  normalizeRetries,
  type DataSet,
  type RetryPolicy,
  type CollectionItem,
  type NetworkOptions,
  FileStore,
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
  apitest init <dir> [--name <name>] [--sample]
  apitest import <file>... [-o <dir>]
  apitest import-curl "<curl command>" [-o <file.yaml>] [--name <name>]
  apitest check [collection-dir]

Run options:
  -e, --env <name>        Environment to use (from <collection>/environments)
      --env-file <path>   Load the environment from a YAML file instead
      --var <key=value>   Set a variable (repeatable, overrides the environment)
      --folder <path>     Only run requests in this folder
      --bail              Stop after the first failed request
      --delay <ms>        Wait between requests
  -d, --data <file>       Data-driven run: a CSV file (first line = column names)
                          or a JSON array of objects. The requests run once per
                          row; each column is a {{variable}} for that row
  -n, --iterations <n>    Run the requests n times (default: the number of data
                          rows, else 1). Rows repeat if n is larger
      --retries <n>       Send a request again up to n times after a network
                          error or a --retry-on status (requests with their own
                          retries: setting keep it)
      --retry-delay <ms>  Wait before the first retry, doubling after each
                          (default: 500)
      --retry-on <codes>  Status codes worth a retry, e.g. 502,503,504
  -r, --reporter <list>   cli, json, junit, html (comma separated; default: cli)
  -o, --out <dir>         Where to write json/junit/html reports (default: ./reports)
  -v, --verbose           Print response bodies of failed requests
      --save-responses <dir>  Save every response body to <dir>, byte for byte
                          (one file per request, named NN-<file name>)
      --proxy <url>       Send requests through this proxy (default: HTTPS_PROXY /
                          HTTP_PROXY; NO_PROXY lists hosts that skip it)
  -k, --insecure          Don't check TLS certificates
      --ca <file>         Trust this CA certificate (PEM) too (repeatable)
      --cert <file>       Client certificate: .pfx/.p12, or PEM with --key <file>
      --cert-passphrase <p>  Passphrase for the client certificate or key
      --persist-vars      Save variables that scripts set (at.environment.set,
                          at.collection.set) as local values in .apitest/
      --no-color          Disable colors

Import converts a Postman collection (v2.0/v2.1), Postman environments, or an
OpenAPI 3.x / Swagger 2.0 file (JSON or YAML) into a new collection folder.
Put environment files after the collection to include them. With only
environment files, -o must point at an existing collection.
  -o, --out <dir>         Folder to create (default: ./<collection-name>)
  -u, --update            Import into the collection at -o that the same file was
                          imported into before: matching requests are updated
                          (your assertions and scripts are kept), new ones are
                          added, nothing is deleted

Check looks for anything local that would be committed to git: .apitest/ (local
values, secrets, tokens) must be ignored and untracked, no secret value may
appear in a shared file, and no file may still have merge conflict markers.
Use it as a pre-commit hook. Exit code 1 when it finds something.

Exit codes: 0 all passed, 1 test failures (or check problems), 2 usage or config error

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
    case 'import':
      return cmdImport(rest);
    case 'import-curl':
      return cmdImportCurl(rest);
    case 'check':
      return cmdCheck(rest);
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
      data: { type: 'string', short: 'd' },
      iterations: { type: 'string', short: 'n' },
      retries: { type: 'string' },
      'retry-delay': { type: 'string' },
      'retry-on': { type: 'string' },
      reporter: { type: 'string', short: 'r', multiple: true },
      out: { type: 'string', short: 'o' },
      verbose: { type: 'boolean', short: 'v' },
      'save-responses': { type: 'string' },
      proxy: { type: 'string' },
      insecure: { type: 'boolean', short: 'k' },
      ca: { type: 'string', multiple: true },
      cert: { type: 'string' },
      key: { type: 'string' },
      'cert-passphrase': { type: 'string' },
      'persist-vars': { type: 'boolean' },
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
    if (!['cli', 'json', 'junit', 'html'].includes(r)) throw new UsageError(`Unknown reporter "${r}". Use cli, json, junit or html`);
  }
  const delayMs = values.delay ? Number(values.delay) : undefined;
  if (delayMs !== undefined && (Number.isNaN(delayMs) || delayMs < 0)) throw new UsageError('--delay must be a number of milliseconds');
  const whole = (flag: string, v: string | undefined, min: number) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) throw new UsageError(`--${flag} must be a whole number of at least ${min}`);
    return n;
  };
  const iterations = whole('iterations', values.iterations, 1);
  const retries = buildRetries(values);

  let dataSet: DataSet | undefined;
  if (values.data) {
    try {
      dataSet = await loadDataFile(values.data);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
  }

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
  // Local values count too: on a developer machine that is where secrets live.
  const secrets = secretValues(environment, collection);
  // OAuth2 access tokens join the masked values as they are fetched.
  const tokens = new Set<string>();
  const mask = (s: string) => maskSecrets(s, [...secrets, ...tokens]);
  const network = networkFromArgs(values);
  const scriptSets: Record<'environment' | 'collection' | 'globals', Record<string, string>> = { environment: {}, collection: {}, globals: {} };
  const showCli = reporters.has('cli');

  if (showCli) {
    const extras = [
      environment ? `env: ${environment.name}` : '',
      dataSet ? `data: ${path.basename(values.data!)} (${dataSet.rows.length} row${dataSet.rows.length === 1 ? '' : 's'})` : '',
      iterations ? `${iterations} iteration${iterations === 1 ? '' : 's'}` : '',
    ].filter(Boolean);
    console.log(`\n${c.bold('apitest')} ${c.dim('·')} ${collection.name}${extras.length ? c.dim(` · ${extras.join(' · ')}`) : ''}\n`);
  }
  for (const e of collection.errors) {
    console.error(`${c.yellow('!')} Could not load ${e.path}: ${e.message}`);
  }

  const controller = new AbortController();
  process.once('SIGINT', () => {
    console.error(c.yellow('\nStopping...'));
    controller.abort();
  });

  // Display names from folder.yaml, e.g. "02-users/01-admin" -> "Users / Admin".
  const folderNames = new Map<string, string>();
  const collectFolders = (items: CollectionItem[], parent: string) => {
    for (const it of items) {
      if (it.kind !== 'folder') continue;
      const label = parent ? `${parent} / ${it.name}` : it.name;
      folderNames.set(it.path, label);
      collectFolders(it.items, label);
    }
  };
  collectFolders(collection.items, '');

  let lastFolder: string | undefined;
  let lastIteration: number | undefined;
  let summary;
  try {
    summary = await runCollection(collection, {
      environment,
      overrides,
      folder: values.folder,
      bail: values.bail,
      delayMs,
      dataRows: dataSet?.rows,
      dataFile: values.data ? path.basename(values.data) : undefined,
      iterations,
      retries,
      signal: controller.signal,
      network,
      onVariableSet: (target, key, value) => {
        scriptSets[target][key] = value;
      },
      onResult: (r) => {
        for (const t of r.extraSecrets ?? []) tokens.add(t);
        if (!showCli) return;
        if (r.iteration !== undefined && r.iteration !== lastIteration) {
          console.log(`${r.iteration > 0 ? '\n' : ''}${c.bold(`Iteration ${r.iteration + 1}`)}`);
          lastIteration = r.iteration;
          lastFolder = undefined;
        }
        const folder = r.path?.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : '';
        if (folder !== lastFolder) {
          if (folder) console.log(`  ${c.cyan(folderNames.get(folder) ?? folder)}`);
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
  if (reporters.has('json') || reporters.has('junit') || reporters.has('html')) await mkdir(outDir, { recursive: true });
  if (reporters.has('json')) {
    const f = path.join(outDir, 'report.json');
    await writeFile(f, toJsonReport(summary, [...secrets, ...tokens]));
    written.push(f);
  }
  if (reporters.has('junit')) {
    const f = path.join(outDir, 'junit.xml');
    await writeFile(f, toJUnit(summary, [...secrets, ...tokens]));
    written.push(f);
  }
  if (reporters.has('html')) {
    const f = path.join(outDir, 'report.html');
    await writeFile(f, toHtmlReport(summary, [...secrets, ...tokens]));
    written.push(f);
  }
  // Bodies are written exactly as received (binary files included), so they are not masked.
  const bodies = values['save-responses'] ? await saveResponseBodies(values['save-responses'], summary.results) : [];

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
  if (summary.iterations) console.log(`${'Iterations:'.padEnd(12)}${summary.iterations}`);
  const retried = summary.results.filter((r) => r.attempts).length;
  if (retried) console.log(`${'Retried:'.padEnd(12)}${retried} request${retried === 1 ? '' : 's'}`);
  console.log(`${'Time:'.padEnd(12)}${summary.durationMs} ms`);
  if (written.length) console.log(`${'Reports:'.padEnd(12)}${written.join(', ')}`);
  if (bodies.length) console.log(`${'Responses:'.padEnd(12)}${bodies.length} saved in ${values['save-responses']}`);
  if (controller.signal.aborted) console.log(c.yellow('Run was stopped before finishing.'));
  const persisted = Object.keys(scriptSets.environment).length + Object.keys(scriptSets.collection).length;
  if (values['persist-vars'] && persisted) {
    const store = new FileStore();
    await store.open(collection.root);
    const known = environment && collection.environments.some((e) => e.id === environment!.id);
    await store.setLocalState({
      ...(known && Object.keys(scriptSets.environment).length ? { environments: { [environment!.id]: scriptSets.environment } } : {}),
      collection: scriptSets.collection,
    });
    console.log(`${'Variables:'.padEnd(12)}${persisted} set by scripts, saved as local values`);
  } else if (persisted) {
    console.log(c.dim(`${persisted} variable(s) set by scripts were kept for this run only (--persist-vars saves them)`));
  }
  const globalsSet = Object.keys(scriptSets.globals).length;
  // The CLI has no globals of its own (they live in the desktop app's settings).
  if (globalsSet) console.log(c.dim(`${globalsSet} global(s) set by scripts were kept for this run only`));
  console.log('');

  return summary.passed && collection.errors.length === 0 && !controller.signal.aborted ? 0 : 1;
}

/** The run's retry setting from --retries, --retry-delay and --retry-on. */
function buildRetries(values: { retries?: string; 'retry-delay'?: string; 'retry-on'?: string }): RetryPolicy | undefined {
  if (values.retries === undefined) {
    if (values['retry-delay'] !== undefined || values['retry-on'] !== undefined) {
      throw new UsageError('--retry-delay and --retry-on need --retries <n>');
    }
    return undefined;
  }
  const statuses = values['retry-on']?.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  try {
    return normalizeRetries({
      count: Number(values.retries),
      ...(values['retry-delay'] !== undefined ? { delayMs: Number(values['retry-delay']) } : {}),
      ...(statuses ? { statuses } : {}),
    });
  } catch (err) {
    // "retries.statuses must ..." reads better as the flag name.
    throw new UsageError((err as Error).message.replace('"retries.statuses"', '--retry-on').replace('"retries.delayMs"', '--retry-delay').replace('"retries"', '--retries'));
  }
}

/** Proxy, TLS and client certificate settings from flags and the usual environment variables. */
function networkFromArgs(values: { proxy?: string; insecure?: boolean; ca?: string[]; cert?: string; key?: string; 'cert-passphrase'?: string }): NetworkOptions {
  const read = (file: string, as?: 'utf8') => {
    if (!existsSync(file)) throw new UsageError(`File not found: ${file}`);
    return as ? readFileSync(file, as) : readFileSync(file);
  };
  const env = (name: string) => process.env[name] ?? process.env[name.toLowerCase()];
  const network: NetworkOptions = {
    verifyTls: !values.insecure,
    noProxy: (env('NO_PROXY') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
  if (values.proxy) network.proxy = values.proxy;
  else if (env('HTTPS_PROXY') || env('HTTP_PROXY')) {
    // HTTPS_PROXY for https URLs, HTTP_PROXY for http ones, as curl does.
    network.resolveProxy = async (url) => (url.startsWith('https:') ? (env('HTTPS_PROXY') ?? env('HTTP_PROXY')) : env('HTTP_PROXY')) || undefined;
  }
  if (values.ca?.length) network.ca = values.ca.map((f) => read(f, 'utf8') as string);
  if (values.cert) {
    const passphrase = values['cert-passphrase'];
    network.clientCertificates = [
      /\.(pfx|p12)$/i.test(values.cert)
        ? { host: '*', pfx: read(values.cert) as Buffer, passphrase }
        : { host: '*', cert: read(values.cert, 'utf8') as string, key: values.key ? (read(values.key, 'utf8') as string) : undefined, passphrase },
    ];
  }
  return network;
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
    `${indent}${icon} ${method} ${r.name}  ${statusColor(`${res.status} ${res.statusText}`)}  ${c.dim(`${res.timeMs} ms · ${formatBytes(res.sizeBytes)}`)}${r.attempts ? `  ${c.yellow(`${r.attempts} attempts`)}` : ''}`,
  );
  if (r.unresolved.length) {
    console.log(`${indent}    ${c.yellow('!')} ${c.yellow(`unresolved variables: ${r.unresolved.join(', ')}`)}`);
  }
  for (const a of r.assertions) {
    const mark = a.passed ? c.green(TICK) : c.red(CROSS);
    const text = mask(a.message);
    console.log(`${indent}    ${mark} ${a.passed ? c.dim(text) : text}`);
  }
  for (const l of r.logs ?? []) {
    const text = mask(`[${l.source}] ${l.message}`);
    console.log(`${indent}    ${l.level === 'error' ? c.red('›') : c.dim('›')} ${l.level === 'error' || l.level === 'warn' ? text : c.dim(text)}`);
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

// ---------- check (M9) ----------
async function cmdCheck(args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: { 'no-color': { type: 'boolean' } } });
  const dir = path.resolve(positionals[0] ?? '.');
  if (!existsSync(path.join(dir, 'collection.yaml'))) throw new UsageError(`${dir} has no collection.yaml. Usage: apitest check [collection-dir]`);
  const res = await checkShared(dir);
  if (res.ok) {
    console.log(`${TICK} Nothing local would be committed (${res.files} files checked)`);
    return 0;
  }
  for (const p of res.problems) console.log(`${CROSS} ${p.message}`);
  console.log(`
${res.problems.length} problem${res.problems.length === 1 ? '' : 's'} in ${res.files} files checked. Values are never printed.`);
  return 1;
}

// ---------- init ----------
async function cmdInit(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' }, sample: { type: 'boolean' }, 'no-color': { type: 'boolean' } },
  });
  const dir = positionals[0];
  if (!dir) throw new UsageError('Usage: apitest init <dir> [--name <name>] [--sample]');
  if (values.sample) {
    try {
      await writeSampleCollection(dir);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    console.log(`Created the sample collection in ${dir} (it calls https://httpbin.org)`);
    console.log(`Run it with: apitest run ${dir} --env httpbin`);
    return 0;
  }
  const name = values.name ?? path.basename(path.resolve(dir));
  await createCollection(dir, name);
  await saveEnvironment(path.resolve(dir), {
    name: 'local',
    variables: [{ key: 'baseUrl', value: 'https://httpbin.org' }],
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

// ---------- import ----------
async function cmdImport(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { out: { type: 'string', short: 'o' }, update: { type: 'boolean', short: 'u' }, 'no-color': { type: 'boolean' } },
  });
  if (!positionals.length) throw new UsageError(`Usage: apitest import <file>... [-o <dir>] [--update]. Supported: ${IMPORT_FORMATS_HELP}.`);

  const parsed: { file: string; result: ImportResult }[] = [];
  for (const file of positionals) {
    if (!existsSync(file)) throw new UsageError(`File not found: ${file}`);
    try {
      parsed.push({ file, result: parseImport(await readFile(file, 'utf8')) });
    } catch (err) {
      throw new UsageError(`${file}: ${(err as Error).message}`);
    }
  }
  const withCollection = parsed.filter((p) => p.result.collection);
  if (withCollection.length > 1) throw new UsageError('Import one collection at a time (environment files can go alongside it).');
  const environments = parsed.flatMap((p) => p.result.environments);
  for (const p of parsed) console.log(`${c.dim('Read')} ${p.file} ${c.dim(`(${p.result.formatLabel})`)}`);

  const imported = withCollection[0]?.result.collection;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let root: string;
  if (values.update) {
    if (!imported) throw new UsageError('--update needs a collection file (Postman collection or OpenAPI/Swagger).');
    const out = values.out ?? '.';
    let res;
    try {
      res = await updateImportedCollection(out, imported, environments);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    const parts = [
      `${plural(res.updated.requests, 'request')} updated`,
      `${plural(res.requests, 'request')} and ${plural(res.folders, 'folder')} added`,
      `${plural(res.examples, 'example')} added`,
    ];
    if (res.environments.length) parts.push(`environments added: ${res.environments.join(', ')}`);
    console.log(`${c.green(TICK)} Updated "${imported.name}" in ${out}: ${parts.join(', ')}`);
    if (res.notInSource.length) {
      console.log(`  ${c.yellow('!')} No longer in the source (left as they are, delete them if you like):`);
      for (const p of res.notInSource) console.log(`      ${p}`);
    }
    if (res.skippedEnvironments.length) console.log(`  ${c.yellow('!')} Environments already there, not changed: ${res.skippedEnvironments.join(', ')}`);
    for (const w of res.warnings) console.log(`  ${c.yellow('!')} ${w}`);
    return 0;
  }
  if (imported) {
    const out = values.out ?? slugify(imported.name);
    let res;
    try {
      res = await writeImportedCollection(out, imported, environments);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    root = res.root;
    const envs = res.environments.length ? `, environments: ${res.environments.join(', ')}` : '';
    const examples = res.examples ? `, ${plural(res.examples, 'example')}` : '';
    console.log(`${c.green(TICK)} Created "${imported.name}" in ${out}: ${plural(res.requests, 'request')}, ${plural(res.folders, 'folder')}${examples}${envs}`);
    for (const w of res.warnings) console.log(`  ${c.yellow('!')} ${w}`);
  } else {
    const out = values.out ?? '.';
    if (!existsSync(path.join(out, 'collection.yaml'))) {
      throw new UsageError(`Only environment files were given, so -o must be an existing collection (no collection.yaml in ${path.resolve(out)}).`);
    }
    root = path.resolve(out);
    const names = await addEnvironments(root, environments);
    console.log(`${c.green(TICK)} Added environments to ${out}: ${names.join(', ')}`);
  }

  const notes = parsed.flatMap((p) => p.result.warnings.map((w) => (parsed.length > 1 ? `${path.basename(p.file)}: ${w}` : w)));
  if (notes.length) {
    console.log(`\n${c.yellow('Notes:')}`);
    for (const w of notes) console.log(`  ${c.yellow('!')} ${w}`);
  }
  if (imported && countItems(imported.items).requests) {
    const rel = path.relative(process.cwd(), root) || '.';
    const env = environments[0] ? ` --env "${environments[0].name}"` : '';
    console.log(`\nRun it with: apitest run ${rel.includes(' ') ? `"${rel}"` : rel}${env}`);
  }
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
