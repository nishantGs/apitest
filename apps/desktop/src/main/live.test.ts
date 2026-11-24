import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { FileStore, SyncClient, itemHashes, writeItemsToFolder, writeSyncLink, type SyncItem } from '@apitest/core';
import { startServer, type TestServer } from '../../../server/test/helpers.js';
import type { SyncEvent } from '../shared/ipc.js';

// The live connection signs in through the account module (Electron's safeStorage): give it a plain client instead.
const account: { current?: { client: SyncClient; server: string; user: { id: string; name: string; email: string } } } = {};
vi.mock('./account.js', () => ({
  accountClient: async () => {
    if (!account.current) throw new Error('not signed in');
    return account.current;
  },
}));
const { LiveSync } = await import('./live.js');

const demoDir = path.resolve(import.meta.dirname, '../../../../examples/demo-collection');
let s: TestServer;
let lead: SyncClient;
let ada: SyncClient;
let tmp: string;
let root: string;
let workspaceId: string;
let collectionId: string;
let itemId: string;

beforeAll(async () => {
  s = await startServer();
  tmp = await mkdtemp(path.join(tmpdir(), 'apitest-live-'));
  lead = new SyncClient(s.baseUrl);
  await lead.register({ email: 'lead@example.com', password: 'lead password', name: 'Lead' });
  workspaceId = (await lead.createWorkspace('W')).id;
  const inv = await lead.invite(workspaceId, 'ada@example.com', 'editor');
  ada = new SyncClient(s.baseUrl);
  await ada.register({ email: 'ada@example.com', password: 'ada password', name: 'Ada', inviteToken: inv.added ? '' : inv.token });
  const col = await new FileStore().open(demoDir);
  collectionId = col.id;
  await lead.uploadCollection(workspaceId, col);
  const { collection, items } = await ada.getItems(workspaceId, collectionId);
  root = (await writeItemsToFolder(path.join(tmp, 'ada'), items as SyncItem[])).root;
  await writeSyncLink(root, { server: s.baseUrl, workspaceId, collectionId, version: collection.version, syncedAt: '', items: itemHashes(items as SyncItem[]) });
  itemId = items.find((i) => i.kind === 'request')!.id;
  account.current = { client: ada, server: s.baseUrl, user: (await ada.me()).user };
}, 60_000);
afterAll(async () => {
  await s?.close();
  await rm(tmp, { recursive: true, force: true });
});

/** The locks the server has right now in the workspace (as a fresh subscriber sees them). */
async function serverLocks(): Promise<string[]> {
  const sock = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${lead.token}` } });
  const locks = await new Promise<{ itemId: string }[]>((resolve) => {
    sock.on('open', () => sock.send(JSON.stringify({ type: 'subscribe', workspaceId })));
    sock.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'locks') resolve(m.locks);
    });
  });
  sock.close();
  return locks.map((l) => l.itemId);
}

async function following() {
  const events: SyncEvent[] = [];
  const live = new LiveSync({ emit: (e) => events.push(e), onRemoteChange: () => undefined, onLockReleased: () => undefined });
  await live.follow(root);
  // The first (empty) list is emitted at once; the second is the server's, once connected and subscribed.
  await vi.waitFor(() => expect(events.filter((e) => e.kind === 'locks').length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
  return { live, events };
}

describe('edit locks from the app (LiveSync)', () => {
  it('takes a lock and lets it go a moment after unlock', async () => {
    const { live } = await following();
    expect(await live.lock(root, itemId)).toEqual({ ok: true });
    expect(await serverLocks()).toEqual([itemId]);
    live.unlock(root, itemId);
    expect(await serverLocks()).toEqual([itemId]); // still held right after: the save goes first
    await vi.waitFor(async () => expect(await serverLocks()).toEqual([]), { timeout: 4000, interval: 200 });
    live.stop();
  });

  it('a quick edit and save (unlock before the lock is even granted) leaves nothing locked', async () => {
    const { live } = await following();
    const taking = live.lock(root, itemId);
    live.unlock(root, itemId);
    await taking;
    await vi.waitFor(async () => expect(await serverLocks()).toEqual([]), { timeout: 4000, interval: 200 });
    live.stop();
  });

  it('editing again before the release went out keeps the lock; the next unlock still releases it', async () => {
    const { live } = await following();
    await live.lock(root, itemId);
    live.unlock(root, itemId);
    expect(await live.lock(root, itemId)).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 2000));
    expect(await serverLocks()).toEqual([itemId]);
    live.unlock(root, itemId);
    await vi.waitFor(async () => expect(await serverLocks()).toEqual([]), { timeout: 4000, interval: 200 });
    live.stop();
  });

  it('edit, save, edit again later: a teammate is told each time the lock is taken and released', async () => {
    const { live } = await following();
    const seen: string[] = [];
    const sock = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${lead.token}` } });
    sock.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'lock.changed' && m.itemId === itemId) seen.push(m.holder ? `taken by ${m.holder.name}` : 'released');
    });
    await new Promise((r) => sock.on('open', r));
    sock.send(JSON.stringify({ type: 'subscribe', workspaceId }));
    await new Promise((r) => setTimeout(r, 300));

    const first = live.lock(root, itemId); // quick edit and save
    live.unlock(root, itemId);
    await first;
    await vi.waitFor(() => expect(seen).toEqual(['taken by Ada', 'released']), { timeout: 4000 });
    expect(await live.lock(root, itemId)).toEqual({ ok: true }); // a later edit
    await vi.waitFor(() => expect(seen).toEqual(['taken by Ada', 'released', 'taken by Ada']), { timeout: 4000 });
    live.unlock(root, itemId);
    await vi.waitFor(() => expect(seen.at(-1)).toBe('released'), { timeout: 4000 });
    sock.close();
    live.stop();
  });

  it('someone else holding it: refused with their name', async () => {
    const { live } = await following();
    const sock = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${lead.token}` } });
    await new Promise((r) => sock.on('open', r));
    sock.send(JSON.stringify({ type: 'lock', workspaceId, collectionId, itemId }));
    await vi.waitFor(async () => expect(await serverLocks()).toEqual([itemId]));
    expect(await live.lock(root, itemId)).toEqual({ ok: false, holder: 'Lead' });
    sock.close();
    live.stop();
  });
});
