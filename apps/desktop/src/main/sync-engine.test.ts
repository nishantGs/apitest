import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { FileStore, SyncClient, flattenRequests, itemHashes, readSyncLink, writeItemsToFolder, writeSyncLink, type InviteResult, type SyncItem } from '@apitest/core';
import { startServer, type TestServer } from '../../../server/test/helpers.js';
import type { SyncEvent } from '../shared/ipc.js';
import { SyncEngine } from './sync-engine.js';

const demoDir = path.resolve(import.meta.dirname, '../../../../examples/demo-collection');
let s: TestServer;
let lead: SyncClient;
let bob: SyncClient;
let vera: SyncClient;
let tmp: string;
beforeAll(async () => {
  s = await startServer();
  tmp = await mkdtemp(path.join(tmpdir(), 'apitest-engine-'));
  lead = new SyncClient(s.baseUrl);
  await lead.register({ email: 'lead@example.com', password: 'lead password', name: 'Lead' });
  bob = new SyncClient(s.baseUrl);
  vera = new SyncClient(s.baseUrl);
}, 60_000);
afterAll(async () => {
  await s?.close();
  await rm(tmp, { recursive: true, force: true });
});

/** The link token of an invitation (people with a proven email are added at once instead, M11c). */
const tokenOf = (r: InviteResult) => (r.added ? '' : r.token);
/** Invites someone into a workspace; they use the link unless they were added at once. */
async function addTo(wid: string, who: SyncClient, email: string, role: 'editor' | 'viewer') {
  const r = await lead.invite(wid, email, role);
  if (!r.added) await who.acceptInvitation(r.token);
}

let n = 0;
/** A workspace with the demo collection, and a linked folder per person (as Open makes it), each with its own engine. */
async function setup() {
  const ws = await lead.createWorkspace(`W${++n}`);
  if (n === 1) {
    const inv = await lead.invite(ws.id, 'bob@example.com', 'editor');
    await bob.register({ email: 'bob@example.com', password: 'bob password', name: 'Bob', inviteToken: tokenOf(inv) });
    const vi = await lead.invite(ws.id, 'vera@example.com', 'viewer');
    await vera.register({ email: 'vera@example.com', password: 'vera password', name: 'Vera', inviteToken: tokenOf(vi) });
  } else {
    await addTo(ws.id, bob, 'bob@example.com', 'editor');
    await addTo(ws.id, vera, 'vera@example.com', 'viewer');
  }
  const col = await new FileStore().open(demoDir);
  await lead.uploadCollection(ws.id, col);

  const open = async (who: SyncClient, name: string) => {
    const { collection, items } = await who.getItems(ws.id, col.id);
    const { root } = await writeItemsToFolder(path.join(tmp, `${name}-${n}`), items as SyncItem[]);
    await writeSyncLink(root, { server: s.baseUrl, workspaceId: ws.id, collectionId: col.id, version: collection.version, syncedAt: '', items: itemHashes(items as SyncItem[]) });
    const events: SyncEvent[] = [];
    const me = (await who.me()).user;
    const account = { current: { client: who, server: s.baseUrl, user: me } };
    const engine = new SyncEngine({ account: async () => account.current, emit: (e) => events.push(e), localDelayMs: 0 });
    const store = new FileStore();
    await store.open(root);
    const req = async (name: string) => flattenRequests((await store.current()).items).find((r) => r.request.name === name)!;
    const rename = async (from: string, to: string) => {
      const r = await req(from);
      await store.saveRequest({ ...r, request: { ...r.request, name: to } });
    };
    return { root, engine, events, store, req, rename, account, sync: (reason: 'local' | 'remote' = 'local') => engine.schedule(root, reason) };
  };
  return { ws, col, open };
}

const fileHas = async (root: string, rel: string, text: string) => (await readFile(path.join(root, rel), 'utf8')).includes(text);

describe('auto-sync engine (M11b)', () => {
  it('a save here goes up as one item; the other folder gets it on the next pass', async () => {
    const { ws, col, open } = await setup();
    const a = await open(lead, 'a');
    const b = await open(bob, 'b');
    const before = (await lead.listCollections(ws.id))[0].version;

    await a.rename('Login', 'Sign in');
    await a.sync();
    const changes = await lead.changesSince(ws.id, col.id, before);
    expect(changes.items.map((i) => i.name)).toEqual(['Sign in']);
    expect(changes.collection.version).toBe(before + 1);
    expect(a.engine.state(a.root)).toEqual({ pending: 0 });
    expect((await readSyncLink(a.root))!.version).toBe(before + 1);

    await b.engine.schedule(b.root, 'remote', 'Lead');
    expect(await fileHas(b.root, '01-login.yaml', 'name: Sign in')).toBe(true);
    expect(b.events).toContainEqual({ root: b.root, kind: 'applied', by: 'Lead', files: 1 });
    // Nothing left to send on either side.
    await a.sync();
    await b.sync();
    // Your own save is never announced to you as news.
    await a.sync('remote');
    expect(a.events.some((e) => e.kind === 'applied')).toBe(false);
    expect((await lead.listCollections(ws.id))[0].version).toBe(before + 1);
  });

  it('edits to different requests in both folders both survive', async () => {
    const { open } = await setup();
    const a = await open(lead, 'a');
    const b = await open(bob, 'b');
    await a.rename('Get user', 'Get user (lead)');
    await b.rename('List users', 'List users (bob)');
    await a.sync();
    await b.sync(); // pushes Bob's change and pulls Lead's
    await a.sync('remote');
    for (const r of [a.root, b.root]) {
      expect(await fileHas(r, 'users/02-get-user.yaml', 'Get user (lead)')).toBe(true);
      expect(await fileHas(r, 'users/03-list-users.yaml', 'List users (bob)')).toBe(true);
    }
  });

  it('deleting a folder here deletes it there, files and all', async () => {
    const { ws, col, open } = await setup();
    const a = await open(lead, 'a');
    const b = await open(bob, 'b');
    const users = (await a.store.current()).items.find((i) => i.kind === 'folder')!;
    await a.store.deleteItem(users.id);
    await a.sync();
    expect((await lead.getItems(ws.id, col.id)).items.some((i) => i.kind === 'folder')).toBe(false);
    await b.sync('remote');
    expect(existsSync(path.join(b.root, 'users'))).toBe(false);
    expect(existsSync(path.join(b.root, '01-login.yaml'))).toBe(true);
  });

  it('offline: changes are kept and sent once the server can be reached', async () => {
    const { ws, col, open } = await setup();
    const a = await open(lead, 'a');
    const online = a.account.current;
    a.account.current = { ...online, client: new SyncClient('http://127.0.0.1:9', lead.token) };
    await a.rename('Login', 'Login (offline)');
    await a.sync();
    expect(a.engine.state(a.root)).toMatchObject({ pending: 1, offline: true });
    expect(a.events.at(-1)).toMatchObject({ kind: 'state', pending: 1, offline: true });

    a.account.current = online;
    await a.sync('remote');
    expect(a.engine.state(a.root)).toEqual({ pending: 0 });
    expect((await lead.getItems(ws.id, col.id)).items.find((i) => i.fileName === '01-login.yaml')!.name).toBe('Login (offline)');
  });

  it("someone's edit lock keeps a change here, still pulling theirs, and sends it when they are done", async () => {
    const { ws, col, open } = await setup();
    const a = await open(lead, 'a');
    const b = await open(bob, 'b');
    const login = (await a.req('Login')).request.id!;

    // Bob opens Login for editing: his app takes the lock.
    const sock = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${bob.token}` } });
    const reply = (type: string) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const on = (raw: WebSocket.RawData) => {
          const m = JSON.parse(String(raw));
          if (m.type === type) {
            sock.off('message', on);
            resolve(m);
          }
        };
        sock.on('message', on);
      });
    await new Promise((r) => sock.on('open', r));
    sock.send(JSON.stringify({ type: 'lock', workspaceId: ws.id, collectionId: col.id, itemId: login }));
    await reply('lock.ok');

    await a.rename('Login', 'Login (lead)');
    await a.sync();
    expect(a.engine.state(a.root)).toMatchObject({ pending: 1, message: expect.stringMatching(/^Bob is editing “Login” right now\. Your change is kept here/) });

    // Meanwhile Bob changes another request: Lead's folder gets it and keeps the unsent edit.
    await b.rename('List users', 'List users (bob)');
    await b.sync();
    await a.sync('remote');
    expect(await fileHas(a.root, 'users/03-list-users.yaml', 'List users (bob)')).toBe(true);
    expect(await fileHas(a.root, '01-login.yaml', 'name: Login (lead)')).toBe(true);
    expect(a.engine.state(a.root)).toMatchObject({ pending: 1 });

    // Bob closes the editor: the lock goes, the next pass sends Lead's edit.
    sock.send(JSON.stringify({ type: 'unlock', workspaceId: ws.id, collectionId: col.id, itemId: login }));
    await reply('unlocked');
    sock.close();
    await a.sync('remote');
    expect(a.engine.state(a.root)).toEqual({ pending: 0 });
    expect((await lead.getItems(ws.id, col.id)).items.find((i) => i.id === login)!.name).toBe('Login (lead)');
  });

  it('viewers get the changes; their own edits stay on their computer', async () => {
    const { ws, col, open } = await setup();
    const a = await open(lead, 'a');
    const v = await open(vera, 'v');
    await v.rename('Login', 'Login (vera)');
    await v.sync();
    expect(v.engine.state(v.root)).toMatchObject({ pending: 1, viewOnly: true });
    expect((await lead.getItems(ws.id, col.id)).items.some((i) => i.name === 'Login (vera)')).toBe(false);

    await a.rename('Get user', 'Get user (lead)');
    await a.sync();
    await v.sync('remote');
    expect(await fileHas(v.root, 'users/02-get-user.yaml', 'Get user (lead)')).toBe(true);
    expect(await fileHas(v.root, '01-login.yaml', 'Login (vera)')).toBe(true);
  });
});
