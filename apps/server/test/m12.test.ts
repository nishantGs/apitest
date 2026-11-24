import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
// @ts-expect-error plain JS module without types
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { flattenRequests, loadCollection } from '../../../packages/core/src/collection.js';
import { runCollection } from '../../../packages/core/src/runner.js';
import { maskSecrets } from '../../../packages/core/src/variables.js';
import { writeItemsToFolder } from '../../../packages/core/src/sync/items.js';
import { toSharedRun } from '../../../packages/core/src/sync/runs.js';
import type { SharedRun } from '../../../packages/core/src/types.js';
import type { SyncClient } from '../../../packages/core/src/sync/client.js';
import { startServer, type TestServer } from './helpers.js';

/*
 * M12: presence, team runs, and a collection moved into a workspace and back
 * out (same ids, still runs).
 */

const demoDir = path.resolve(import.meta.dirname, '../../../examples/demo-collection');
let s: TestServer;
let lead: SyncClient;
let bob: SyncClient;
let vera: SyncClient;
let outsider: SyncClient;
let wid: string;
let cid: string;
let demo: Server;
let demoUrl: string;

beforeAll(async () => {
  demo = createDemoServer();
  await new Promise<void>((r) => demo.listen(0, '127.0.0.1', r));
  demoUrl = `http://127.0.0.1:${(demo.address() as AddressInfo).port}`;
  s = await startServer({ signup: 'open' });
  lead = s.client();
  await lead.register({ email: 'lead@example.com', password: 'lead password', name: 'Lead' });
  bob = s.client();
  await bob.register({ email: 'bob@example.com', password: 'bob password', name: 'Bob' });
  vera = s.client();
  await vera.register({ email: 'vera@example.com', password: 'vera password', name: 'Vera' });
  outsider = s.client();
  await outsider.register({ email: 'out@example.com', password: 'out password', name: 'Outsider' });
  wid = (await lead.createWorkspace('QA team')).id;
  for (const [c, email, role] of [
    [bob, 'bob@example.com', 'editor'],
    [vera, 'vera@example.com', 'viewer'],
  ] as const) {
    const inv = await lead.invite(wid, email, role);
    if (!inv.added) await c.acceptInvitation(inv.token);
  }
  const col = await loadCollection(demoDir);
  cid = col.id;
  await lead.uploadCollection(wid, col);
}, 60_000);

afterAll(async () => {
  await s?.close();
  await new Promise<void>((r) => demo.close(() => r()));
});

/** As the app's main process masks results (ipc.ts maskDeep). */
const maskDeep = <T>(v: T, secrets: string[]): T => JSON.parse(maskSecrets(JSON.stringify(v), secrets)) as T;

type Msg = Record<string, unknown>;
function connect(token: string) {
  return new Promise<{ ws: WebSocket; next: (type: string, match?: (m: Msg) => boolean) => Promise<Msg>; send: (m: Msg) => void }>((resolve, reject) => {
    const ws = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${token}` } });
    const queue: Msg[] = [];
    const waiting: { type: string; match?: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Msg;
      const i = waiting.findIndex((w) => w.type === msg.type && (!w.match || w.match(msg)));
      if (i >= 0) waiting.splice(i, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    const next = (type: string, match?: (m: Msg) => boolean) =>
      new Promise<Msg>((res, rej) => {
        const i = queue.findIndex((m) => m.type === type && (!match || match(m)));
        if (i >= 0) return res(queue.splice(i, 1)[0]);
        waiting.push({ type, match, resolve: res });
        setTimeout(() => rej(new Error(`no ${type} message`)), 5000);
      });
    ws.on('open', () => resolve({ ws, next, send: (m) => ws.send(JSON.stringify(m)) }));
    ws.on('error', reject);
  });
}

async function subscribed(token: string) {
  const c = await connect(token);
  c.send({ type: 'subscribe', workspaceId: wid });
  await c.next('subscribed');
  return c;
}

describe('M12: presence', () => {
  it('shows who views which request, to everyone in the workspace, and clears it when they close', async () => {
    const leadWs = await subscribed(lead.token!);
    await leadWs.next('presence');
    const bobWs = await subscribed(bob.token!);
    const login = flattenRequests((await loadCollection(demoDir)).items)[0].request.id!;

    bobWs.send({ type: 'view', workspaceId: wid, collectionId: cid, itemId: login });
    await bobWs.next('viewed');
    const seen = await leadWs.next('presence.changed');
    expect(seen).toMatchObject({ workspaceId: wid, collectionId: cid, viewers: [{ name: 'Bob', itemId: login }] });

    // Someone subscribing later gets the current presence at once.
    const veraWs = await subscribed(vera.token!);
    const now = await veraWs.next('presence');
    expect(now.collections).toEqual([{ workspaceId: wid, collectionId: cid, viewers: [expect.objectContaining({ name: 'Bob', itemId: login })] }]);

    // The collection open, no request.
    bobWs.send({ type: 'view', workspaceId: wid, collectionId: cid, itemId: null });
    expect((await leadWs.next('presence.changed')).viewers).toEqual([expect.objectContaining({ name: 'Bob', itemId: null })]);

    // Closing the app clears it.
    bobWs.ws.close();
    expect((await leadWs.next('presence.changed')).viewers).toEqual([]);
    leadWs.ws.close();
    veraWs.ws.close();
  });

  it('nothing open, unsubscribing, and leaving the workspace clear a view; outsiders cannot report one', async () => {
    const leadWs = await subscribed(lead.token!);
    const bobWs = await subscribed(bob.token!);
    bobWs.send({ type: 'view', workspaceId: wid, collectionId: cid, itemId: null });
    await leadWs.next('presence.changed', (m) => (m.viewers as unknown[]).length === 1);
    bobWs.send({ type: 'view', workspaceId: wid, collectionId: null });
    await leadWs.next('presence.changed', (m) => (m.viewers as unknown[]).length === 0);

    bobWs.send({ type: 'view', workspaceId: wid, collectionId: cid, itemId: null });
    await leadWs.next('presence.changed', (m) => (m.viewers as unknown[]).length === 1);
    bobWs.send({ type: 'unsubscribe', workspaceId: wid });
    await leadWs.next('presence.changed', (m) => (m.viewers as unknown[]).length === 0);

    const outWs = await connect(outsider.token!);
    outWs.send({ type: 'view', workspaceId: wid, collectionId: cid, itemId: null, id: 'x' });
    expect(await outWs.next('error')).toMatchObject({ message: 'No such workspace', id: 'x' });
    for (const c of [leadWs, bobWs, outWs]) c.ws.close();
  });
});

describe('M12: team runs', () => {
  const runDemo = async (password = 'secret') => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, { environment: 'local', overrides: { baseUrl: demoUrl, password } });
    // The app masks every result before anything else sees it.
    return toSharedRun(maskDeep(summary, ['secret']), { source: 'app' });
  };

  it('stores a run summary without bodies or headers, lists it newest first and announces it', async () => {
    const leadWs = await subscribed(lead.token!);
    const run = await runDemo();
    expect(run.passed).toBe(true);
    const text = JSON.stringify(run);
    expect(text).not.toContain('"headers"');
    expect(text).not.toContain('"body"');
    expect(text).not.toContain('demo-token-123'); // an extracted token, in a response body: never shared
    expect(text).not.toMatch(/"secret"(?!:)/); // the password's value (not a "secret": key)

    // Viewers may share runs too: running changes nothing.
    const added = await vera.addRun(wid, cid, run);
    expect(added).toMatchObject({ by: { name: 'Vera' }, run: { passed: true, source: 'app', totals: { requests: 5, failedRequests: 0 } } });
    expect(added.run.results).toHaveLength(5);
    const event = await leadWs.next('run.added');
    expect(event).toMatchObject({ workspaceId: wid, collectionId: cid, run: { id: added.id, by: { name: 'Vera' } } });

    const failing = await runDemo('wrong');
    expect(failing.passed).toBe(false);
    const second = await bob.addRun(wid, cid, failing);
    const list = await lead.listRuns(wid, cid);
    expect(list.map((r) => r.id).slice(0, 2)).toEqual([second.id, added.id]);
    expect(list[0].run.results).toEqual([]);
    const detail = await lead.getRun(wid, cid, second.id);
    const login = detail.run.results[0];
    expect(login).toMatchObject({ name: 'Login', method: 'POST', status: 401, passed: false });
    expect(login.failures.length).toBeGreaterThan(0);
    leadWs.ws.close();
  });

  it('refuses things that are not run summaries, and non-members', async () => {
    const run = await runDemo();
    const withHeaders = { ...run, results: [{ ...run.results[0], headers: { authorization: 'Bearer x' } }] } as unknown as SharedRun;
    await expect(lead.addRun(wid, cid, withHeaders)).rejects.toMatchObject({ status: 400, code: 'invalid_run' });
    await expect(lead.addRun(wid, cid, { collection: 'x' } as SharedRun)).rejects.toMatchObject({ status: 400 });
    await expect(outsider.addRun(wid, cid, run)).rejects.toMatchObject({ status: 404 });
    await expect(outsider.listRuns(wid, cid)).rejects.toMatchObject({ status: 404 });
    await expect(lead.addRun(wid, '0190a3b4-0000-7000-8000-00000000abcd', run)).rejects.toMatchObject({ status: 404 });
  });

  it('keeps the last 200 per collection', async () => {
    const run = await runDemo();
    const small = { ...run, results: [] };
    for (let i = 0; i < 205; i++) await lead.addRun(wid, cid, { ...small, durationMs: i });
    const list = await lead.listRuns(wid, cid, 500);
    expect(list).toHaveLength(200);
    expect(list[0].run.durationMs).toBe(204);
  }, 60_000);
});

describe('M12: into a workspace and back out', () => {
  it('a git-based collection keeps its ids and still passes its runs', async () => {
    // A collection as kept in git (old format: ids derived from paths, a secret written in the environment file).
    const gitCopy = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-m12-git-')), 'demo');
    await cp(demoDir, gitCopy, { recursive: true });
    const before = await loadCollection(gitCopy);
    const ws = await lead.createWorkspace('Round trip');
    await lead.uploadCollection(ws.id, before);

    // Back out: a teammate's copy, downloaded and then unlinked (no .apitest/sync.json): a plain folder again.
    const { items } = await bob.getItems(ws.id, before.id).catch(async () => {
      const inv = await lead.invite(ws.id, 'bob@example.com', 'editor');
      if (!inv.added) await bob.acceptInvitation(inv.token);
      return bob.getItems(ws.id, before.id);
    });
    const { root } = await writeItemsToFolder(path.join(await mkdtemp(path.join(tmpdir(), 'apitest-m12-out-')), 'demo'), items);
    const after = await loadCollection(root);

    const ids = (c: typeof before) => ({
      collection: c.id,
      folders: c.items.filter((i) => i.kind === 'folder').map((f) => [f.path, f.kind === 'folder' ? f.id : '']),
      requests: flattenRequests(c.items).map((r) => [r.path, r.request.id]),
      environments: c.environments.map((e) => [e.name, e.id]),
    });
    expect(ids(after)).toEqual(ids(before));

    // Both run green against the demo API. The secret never travelled: the teammate sets their own.
    for (const c of [before, after]) {
      const summary = await runCollection(c, { environment: 'local', overrides: { baseUrl: demoUrl, password: 'secret' } });
      const failures = summary.results.flatMap((r) => [r.error, ...r.assertions.filter((a) => !a.passed).map((a) => a.message)]).filter(Boolean);
      expect(failures).toEqual([]);
    }
    const env = after.environments.find((e) => e.name === 'local')!;
    expect(env.variables.find((v) => v.key === 'password')).toMatchObject({ secret: true });
    expect(env.variables.find((v) => v.key === 'password')).not.toHaveProperty('value');
  });
});
