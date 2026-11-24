import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
// @ts-expect-error plain JS module without types
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { createCollection, loadCollection, normalizeRequest, saveRequest, serializeRequest } from '../src/collection.js';
import { loadDataFile, parseCsv, parseDataFile, parseJsonData } from '../src/data.js';
import { toHtmlReport } from '../src/html-report.js';
import { toJUnit } from '../src/reporters.js';
import { retryDelay, runCollection } from '../src/runner.js';

const repo = path.resolve(__dirname, '../../..');
const demoDir = path.join(repo, 'examples/demo-collection');
const usersCsv = path.join(repo, 'examples/data/users.csv');

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createDemoServer();
  await new Promise<void>((r) => server.listen(0, r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('data files', () => {
  it('parses CSV with quotes, CRLF, a BOM and blank lines', () => {
    const csv = '﻿name, email ,note\r\n"Shrestha, Gita",g@example.com,"says ""hi"""\r\n\r\nRam,r@example.com,"two\nlines"\r\nHari,h@example.com\r\n';
    expect(parseCsv(csv)).toEqual({
      columns: ['name', 'email', 'note'],
      rows: [
        { name: 'Shrestha, Gita', email: 'g@example.com', note: 'says "hi"' },
        { name: 'Ram', email: 'r@example.com', note: 'two\nlines' },
        { name: 'Hari', email: 'h@example.com' },
      ],
    });
    expect(parseCsv('a,b\n1,\n').rows).toEqual([{ a: '1', b: '' }]);
    expect(parseCsv('a\n1').rows).toEqual([{ a: '1' }]); // no newline at the end
  });

  it('gives clear CSV errors', () => {
    expect(() => parseCsv('')).toThrow(/empty/);
    expect(() => parseCsv('a,b\n1,2,3\n')).toThrow(/row 2 has 3 fields/);
    expect(() => parseCsv('a,a\n1,2\n')).toThrow(/"a" twice/);
    expect(() => parseCsv('a,\n1,2\n')).toThrow(/Column 2 .* no name/);
    expect(() => parseCsv('a\n"open\n')).toThrow(/never closed/);
    expect(() => parseCsv('a\nx"y\n')).toThrow(/must itself be quoted/);
  });

  it('parses JSON arrays and turns values into strings', () => {
    expect(parseJsonData('[{"n": "Ram", "age": 30, "ok": true, "tags": ["a"], "x": null}, {"extra": "1"}]')).toEqual({
      columns: ['n', 'age', 'ok', 'tags', 'x', 'extra'],
      rows: [{ n: 'Ram', age: '30', ok: 'true', tags: '["a"]', x: '' }, { extra: '1' }],
    });
    expect(() => parseJsonData('{"a": 1}')).toThrow(/array of objects/);
    expect(() => parseJsonData('[1]')).toThrow(/Item 1 .* not an object/);
    expect(() => parseJsonData('[')).toThrow(/not valid JSON/);
  });

  it('picks the format by extension or content, and refuses empty files', async () => {
    expect(parseDataFile('[{"a":"1"}]').rows).toEqual([{ a: '1' }]);
    expect(parseDataFile('a\n1\n', 'x.txt').rows).toEqual([{ a: '1' }]);
    expect(() => parseDataFile('a\n', 'only-header.csv')).toThrow(/only-header.csv has no rows/);
    expect((await loadDataFile(usersCsv)).rows.map((r) => r.fullName)).toEqual(['Sita', 'Hari', 'Shrestha, Gita']);
    await expect(loadDataFile(path.join(repo, 'nope.csv'))).rejects.toThrow(/not found/);
  });
});

describe('retries setting', () => {
  it('round-trips in YAML, with a short form', () => {
    const short = normalizeRequest({ name: 'a', url: 'http://x', retries: 2 });
    expect(short.retries).toEqual({ count: 2 });
    expect(serializeRequest(short)).toMatch(/^retries: 2$/m);

    const full = normalizeRequest(YAML.parse('name: a\nurl: http://x\nretries:\n  count: 3\n  delayMs: 100\n  statuses: [502, 503]\n'));
    expect(full.retries).toEqual({ count: 3, delayMs: 100, statuses: [502, 503] });
    expect(normalizeRequest(YAML.parse(serializeRequest(full)))).toEqual(full);
  });

  it('rejects bad values', () => {
    expect(() => normalizeRequest({ name: 'a', url: 'http://x', retries: -1 })).toThrow(/whole number/);
    expect(() => normalizeRequest({ name: 'a', url: 'http://x', retries: 11 })).toThrow(/0 to 10/);
    expect(() => normalizeRequest({ name: 'a', url: 'http://x', retries: { count: 1, statuses: [99] } })).toThrow(/status codes/);
  });

  it('backs off exponentially, capped at 30 s', () => {
    expect([1, 2, 3].map((n) => retryDelay({ count: 3, delayMs: 100 }, n))).toEqual([100, 200, 400]);
    expect(retryDelay({ count: 3 }, 1)).toBe(500);
    expect(retryDelay({ count: 10, delayMs: 20_000 }, 4)).toBe(30_000);
  });
});

async function flakyCollection(retries?: unknown): Promise<string> {
  const root = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-retry-')), 'c');
  await createCollection(root, 'Retry');
  await saveRequest(root, '01-flaky.yaml', normalizeRequest({
    name: 'Flaky',
    url: '{{baseUrl}}/flaky?key={{key}}&fail=2',
    assert: [{ status: 200 }],
    ...(retries !== undefined ? { retries } : {}),
  }));
  return root;
}

describe('data-driven runs', () => {
  it('runs the collection once per data row, each row a variable layer', async () => {
    const col = await loadCollection(demoDir);
    const { rows } = await loadDataFile(usersCsv);
    const seen: { index: number; total: number; iteration?: number }[] = [];
    const summary = await runCollection(col, {
      environment: 'local',
      overrides: { baseUrl },
      dataRows: rows,
      dataFile: 'users.csv',
      onRequestStart: (i) => seen.push({ index: i.index, total: i.total, iteration: i.iteration }),
    });
    const failures = summary.results.flatMap((r) => [r.error, ...r.assertions.filter((a) => !a.passed).map((a) => a.message)]).filter(Boolean);
    expect(failures).toEqual([]);
    expect(summary.iterations).toBe(3);
    expect(summary.dataFile).toBe('users.csv');
    expect(summary.totals.requests).toBe(15);
    expect(seen[14]).toEqual({ index: 14, total: 15, iteration: 2 });
    const created = summary.results.filter((r) => r.name === 'Create user');
    expect(created.map((r) => r.iteration)).toEqual([0, 1, 2]);
    expect(created.map((r) => (r.response?.json as { name: string }).name)).toEqual(['Sita', 'Hari', 'Shrestha, Gita']);
  });

  it('repeats rows when there are more iterations, and runs without data too', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, {
      environment: 'local',
      overrides: { baseUrl },
      folder: 'users',
      dataRows: [{ fullName: 'A' }, { fullName: 'B' }],
      iterations: 3,
      // users/ needs the token that Login extracts
      data: { token: 'demo-token-123' },
    });
    expect(summary.passed).toBe(true);
    const names = summary.results.filter((r) => r.name === 'Create user').map((r) => (r.response?.json as { name: string }).name);
    expect(names).toEqual(['A', 'B', 'A']);

    const plain = await runCollection(col, { environment: 'local', overrides: { baseUrl }, iterations: 2 });
    expect(plain.passed).toBe(true);
    expect(plain.results.map((r) => r.iteration)).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
    // the collection's own fullName is used without a data file
    expect((plain.results[1].response?.json as { name: string }).name).toBe('Ram');
  });

  it('a single iteration has no iteration numbers', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, { environment: 'local', overrides: { baseUrl }, dataRows: [{ fullName: 'Solo' }] });
    expect(summary.iterations).toBeUndefined();
    expect(summary.results.every((r) => r.iteration === undefined)).toBe(true);
  });

  it('bail stops every iteration', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, { environment: 'local', overrides: { baseUrl, password: 'wrong' }, iterations: 3, bail: true });
    expect(summary.results).toHaveLength(1);
  });

  it('only runs the listed requests (re-run failed)', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, { environment: 'local', overrides: { baseUrl }, only: ['01-login.yaml', 'users/03-list-users.yaml'] });
    expect(summary.results.map((r) => r.name)).toEqual(['Login', 'List users']);
    await expect(runCollection(col, { only: ['gone.yaml'] })).rejects.toThrow(/None of the requests/);
  });

  it('rejects bad iteration counts and empty data', async () => {
    const col = await loadCollection(demoDir);
    await expect(runCollection(col, { iterations: 0 })).rejects.toThrow(/at least 1/);
    await expect(runCollection(col, { dataRows: [] })).rejects.toThrow(/no rows/);
  });
});

describe('retries', () => {
  it('retries listed statuses with backoff and records the attempts', async () => {
    const root = await flakyCollection({ count: 3, delayMs: 10, statuses: [503] });
    const col = await loadCollection(root);
    const summary = await runCollection(col, { overrides: { baseUrl, key: `a-${Date.now()}` } });
    const r = summary.results[0];
    expect(r.passed).toBe(true);
    expect(r.attempts).toBe(3);
    expect(r.logs?.filter((l) => l.source === 'retry').map((l) => l.message)).toEqual([
      expect.stringMatching(/Attempt 1 failed \(503 Service Unavailable\); retrying in 10 ms \(1 of 3/),
      expect.stringMatching(/Attempt 2 failed .* retrying in 20 ms/),
    ]);
  });

  it('gives up after count retries, and does not retry unlisted statuses', async () => {
    const root = await flakyCollection();
    const col = await loadCollection(root);
    const few = await runCollection(col, { overrides: { baseUrl, key: `b-${Date.now()}` }, retries: { count: 1, delayMs: 1, statuses: [503] } });
    expect(few.results[0].response?.status).toBe(503);
    expect(few.results[0].attempts).toBe(2);
    expect(few.passed).toBe(false);

    const unlisted = await runCollection(col, { overrides: { baseUrl, key: `c-${Date.now()}` }, retries: { count: 3, delayMs: 1, statuses: [502] } });
    expect(unlisted.results[0].attempts).toBeUndefined();
  });

  it('the run setting applies to requests without their own; the request setting wins', async () => {
    const root = await flakyCollection({ count: 0 });
    const col = await loadCollection(root);
    const summary = await runCollection(col, { overrides: { baseUrl, key: `d-${Date.now()}` }, retries: { count: 5, delayMs: 1, statuses: [503] } });
    expect(summary.results[0].attempts).toBeUndefined();
    expect(summary.results[0].response?.status).toBe(503);
  });

  it('retries network errors', async () => {
    const root = await flakyCollection();
    const col = await loadCollection(root);
    // Nothing listens on port 9 (discard) on test machines.
    const summary = await runCollection(col, { overrides: { baseUrl: 'http://127.0.0.1:9', key: 'x' }, retries: { count: 2, delayMs: 1 } });
    expect(summary.results[0].error).toBeTruthy();
    expect(summary.results[0].attempts).toBe(3);
  });

  it('stopping the run ends the wait between attempts', async () => {
    const root = await flakyCollection({ count: 3, delayMs: 10_000, statuses: [503] });
    const col = await loadCollection(root);
    const ctrl = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ctrl.abort(), 200);
    const summary = await runCollection(col, { overrides: { baseUrl, key: `e-${Date.now()}` }, signal: ctrl.signal });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(summary.results[0].attempts).toBeUndefined();
    expect(summary.results[0].response?.status).toBe(503);
  });
});

describe('reports', () => {
  it('HTML report: self-contained, grouped by iteration, secrets masked and escaped', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, {
      environment: 'local',
      overrides: { baseUrl },
      dataRows: [{ fullName: '<b>Sita</b>' }, { fullName: 'Hari' }],
      dataFile: 'users.csv',
    });
    const html = toHtmlReport(summary, ['secret', 'demo-token-123']);
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).not.toMatch(/<(script|link)[^>]+(src|href)=/); // nothing loaded from elsewhere
    expect(html).toContain('<h2>Iteration 1 ');
    expect(html).toContain('<h2>Iteration 2 ');
    expect(html).toContain('<dt>Data file</dt><dd>users.csv</dd>');
    expect(html).toContain('&lt;b&gt;Sita&lt;/b&gt;');
    expect(html).not.toContain('<b>Sita</b>');
    expect(html).not.toContain('demo-token-123');
    expect(html).not.toContain('"secret"');
    expect(html).toContain('Bearer ****');
    expect((html.match(/<details class="req /g) ?? []).length).toBe(10);
  });

  it('HTML report opens failures and shows retries', async () => {
    const root = await flakyCollection({ count: 1, delayMs: 1, statuses: [503] });
    const summary = await runCollection(await loadCollection(root), { overrides: { baseUrl, key: `f-${Date.now()}` } });
    const html = toHtmlReport(summary);
    expect(html).toContain('<details class="req fail" open>');
    expect(html).toContain('2 attempts');
    expect(html).toContain('class="top fail"');
  });

  it('JUnit names iterations and notes retries', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, { environment: 'local', overrides: { baseUrl }, iterations: 2 });
    const xml = toJUnit(summary);
    expect(xml).toContain('name="Login [iteration 1]"');
    expect(xml).toContain('name="Delete user [iteration 2]"');
  });
});

const cli = path.join(repo, 'packages/cli/dist/index.js');

describe.skipIf(!existsSync(cli))('CLI (needs npm run build)', () => {
  const run = (args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(process.execPath, [cli, ...args, '--no-color'], { cwd: repo }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
      );
    });

  it('apitest run --data users.csv -r html writes a correct report', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'apitest-cli-'));
    const res = await run(['run', demoDir, '-e', 'local', '--var', `baseUrl=${baseUrl}`, '--data', usersCsv, '-r', 'cli,html,junit', '-o', out]);
    expect(res.out).toContain('data: users.csv (3 rows)');
    expect(res.out).toContain('Iteration 3');
    expect(res.out).toMatch(/Requests:\s+15 passed, 15 total/);
    expect(res.code).toBe(0);
    const html = await readFile(path.join(out, 'report.html'), 'utf8');
    expect(html).toContain('<div class="verdict">Passed</div>');
    expect(html).toContain('<h2>Iteration 3 <span class="muted">5/5 passed</span></h2>');
    expect(html).toContain('Shrestha, Gita');
    // The environment's password is a secret: masked in the login body
    expect(html).toMatch(/password&quot;:\s*&quot;\*\*\*\*&quot;/);
    expect(html).not.toMatch(/password&quot;:\s*&quot;secret/);
    const xml = await readFile(path.join(out, 'junit.xml'), 'utf8');
    expect(xml).toContain('tests="15"');
  });

  it('retry flags, and usage errors', async () => {
    const root = await flakyCollection();
    const ok = await run(['run', root, '--var', `baseUrl=${baseUrl}`, '--var', `key=g-${Date.now()}`, '--retries', '2', '--retry-delay', '1', '--retry-on', '503']);
    expect(ok.out).toContain('3 attempts');
    expect(ok.out).toMatch(/Retried:\s+1 request/);
    expect(ok.code).toBe(0);

    expect((await run(['run', root, '--retry-on', '503'])).code).toBe(2);
    const bad = await run(['run', root, '--retries', '1', '--retry-on', 'x']);
    expect(bad.out).toContain('--retry-on must be a list of HTTP status codes');
    expect((await run(['run', root, '-n', '0'])).out).toContain('--iterations must be a whole number of at least 1');
    const badData = path.join(root, 'bad.csv');
    await writeFile(badData, 'a,b\n1,2,3\n');
    const r = await run(['run', root, '--data', badData]);
    expect(r.code).toBe(2);
    expect(r.out).toContain('bad.csv: CSV row 2 has 3 fields');
    // Five CLI processes one after another: over 5 s when the whole suite runs in parallel.
  }, 30_000);
});
