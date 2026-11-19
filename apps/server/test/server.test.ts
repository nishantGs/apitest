import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request } from 'undici';
import WebSocket from 'ws';
import { loadCollection, flattenRequests } from '../../../packages/core/src/collection.js';
import { FileStore } from '../../../packages/core/src/store/file-store.js';
import { collectionToItems } from '../../../packages/core/src/sync/items.js';
import { SyncError, type SyncClient } from '../../../packages/core/src/sync/client.js';
import { startServer, type TestServer } from './helpers.js';

const demoDir = path.resolve(import.meta.dirname, '../../../examples/demo-collection');
const temp = (name: string) => mkdtemp(path.join(tmpdir(), `apitest-server-${name}-`));

/** The demo collection plus the parts a plain copy doesn't have: an example with a binary body, a script file, a folder secret. */
async function richCollection(): Promise<string> {
  const root = path.join(await temp('src'), 'demo');
  await cp(demoDir, root, { recursive: true });
  const store = new FileStore();
  const col = await store.open(root);
  const login = flattenRequests(col.items).find((i) => i.request.name === 'Login')!;
  const pdf = Buffer.from('%PDF-1.4\n\x00\x01\x02 binary bytes\n%%EOF');
  await store.saveExample(
    login.request.id!,
    {
      id: '0190a3b4-0000-7000-8000-000000000001',
      name: 'Report',
      savedAt: '2026-11-19T10:00:00.000Z',
      request: { method: 'GET', url: 'http://localhost:4010/files/report.pdf', headers: {} },
      response: { status: 200, statusText: 'OK', headers: { 'content-type': 'application/pdf' }, binary: true },
    },
    { raw: pdf },
  );
  await mkdir(path.join(root, 'scripts'));
  await writeFile(path.join(root, 'scripts', 'sign.js'), "at.request.headers['X-Signed'] = 'yes';\n");
  await store.saveRequest({ ...login, request: { ...login.request, scripts: { pre: { file: 'scripts/sign.js' } } } });
  const users = col.items.find((i) => i.kind === 'folder')!;
  if (users.kind === 'folder') {
    await store.saveFolder({ ...users, variables: [{ key: 'folderToken', value: 'top-secret-folder', secret: true }, { key: 'pageSize', value: '20' }] });
  }
  return root;
}

let s: TestServer;
let owner: SyncClient;
let workspaceId: string;
beforeAll(async () => {
  s = await startServer();
  owner = s.client();
  await owner.register({ email: 'Owner@Example.com', password: 'correct horse battery', name: 'Olivia Owner' });
  workspaceId = (await owner.createWorkspace('Team API')).id;
}, 60_000);
afterAll(() => s?.close());

describe('M10: workspace, invitation, collection upload and download', () => {
  it('creates a workspace, invites a member, and moves a collection through the API intact (same ids)', async () => {
    // Invite Bob as an editor; he signs up with the invitation.
    const inv = await owner.invite(workspaceId, 'bob@example.com', 'editor');
    expect(inv.url).toBe(`${s.baseUrl}/invite/${inv.token}`);
    const preview = await request(`${s.baseUrl}/api/invitations/${inv.token}`).then((r) => r.body.json());
    expect(preview).toMatchObject({ workspace: { id: workspaceId, name: 'Team API' }, email: 'bob@example.com', role: 'editor', invitedBy: 'Olivia Owner' });
    const bob = s.client();
    await bob.register({ email: 'bob@example.com', password: 'bobs password', name: 'Bob', inviteToken: inv.token });
    expect((await bob.listWorkspaces()).map((w) => [w.name, w.role])).toEqual([['Team API', 'editor']]);
    expect((await owner.getWorkspace(workspaceId)).members.map((m) => [m.email, m.role])).toEqual([
      ['owner@example.com', 'owner'],
      ['bob@example.com', 'editor'],
    ]);

    // Upload from disk.
    const root = await richCollection();
    const original = await loadCollection(root);
    const uploaded = await owner.uploadCollection(workspaceId, original);
    expect(uploaded).toMatchObject({ id: original.id, name: 'Demo API', version: 1 });
    expect((await bob.listCollections(workspaceId)).map((c) => c.id)).toEqual([original.id]);

    // Secrets and local values never reach the server.
    const stored = JSON.stringify(await s.db.query('select data from items'));
    expect(stored).not.toContain('top-secret-folder');
    expect(stored).not.toContain('"value":"secret"'); // the demo environment's password value
    expect(stored).toContain('{"key":"password","secret":true}'); // flagged, without its value
    expect(stored).toContain('"password"'); // ...but the variable itself is there

    // Bob downloads it into an empty folder.
    const dir = path.join(await temp('dl'), 'demo');
    const { collection: downloaded, warnings } = await bob.downloadCollection(workspaceId, original.id, dir);
    expect(warnings).toEqual([]);
    expect(downloaded.errors).toEqual([]);

    // Same ids, same content, item for item.
    // Exactly the same, key order included: a JSON body must come back byte for byte, or git would show changes.
    expect(JSON.stringify(await collectionToItems(downloaded))).toBe(JSON.stringify(await collectionToItems(original)));
    expect(flattenRequests(downloaded.items).map((i) => [i.path, i.request.id])).toEqual(flattenRequests(original.items).map((i) => [i.path, i.request.id]));
    expect(downloaded.environments.map((e) => e.id)).toEqual(original.environments.map((e) => e.id));
    // The binary example body is byte for byte the same, and the script file came along.
    const exDir = (r: string) => path.join(r, '01-login.examples');
    const bodyFile = (await readFile(path.join(exDir(root), 'report.yaml'), 'utf8')).match(/bodyFile: (.+)/)![1];
    expect(await readFile(path.join(exDir(dir), bodyFile))).toEqual(await readFile(path.join(exDir(root), bodyFile)));
    expect(await readFile(path.join(dir, 'scripts', 'sign.js'), 'utf8')).toBe("at.request.headers['X-Signed'] = 'yes';\n");
    // No local state was written: secrets stay on the machine they were typed on.
    expect(existsSync(path.join(dir, '.apitest', 'local.yaml'))).toBe(false);
  });

  it('a second upload only bumps the version when something changed, and lists the changes', async () => {
    const root = await richCollection();
    const col = await loadCollection(root);
    const first = await owner.uploadCollection(workspaceId, col);
    const again = await owner.uploadCollection(workspaceId, await loadCollection(root));
    expect(again.version).toBe(first.version);

    const store = new FileStore();
    await store.open(root);
    const list = flattenRequests(col.items).find((i) => i.request.name === 'List users')!;
    await store.saveRequest({ ...list, request: { ...list.request, params: { page: '2' } } });
    const del = flattenRequests(col.items).find((i) => i.request.name === 'Delete user')!;
    await store.deleteItem(del.request.id!);
    const third = await owner.uploadCollection(workspaceId, await loadCollection(root));
    expect(third.version).toBe(first.version + 1);

    const changes = await request(`${s.baseUrl}/api/workspaces/${workspaceId}/collections/${col.id}/changes?since=${first.version}`, {
      headers: { authorization: `Bearer ${owner.token}` },
    }).then((r) => r.body.json() as Promise<{ items: { id: string; deleted?: boolean; data: { params?: unknown } }[] }>);
    expect(changes.items.map((i) => [i.id, i.deleted ?? false]).sort()).toEqual(
      [
        [list.request.id, false],
        [del.request.id, true],
      ].sort(),
    );
    expect(changes.items.find((i) => i.id === list.request.id)!.data.params).toEqual({ page: '2' });
    const { items } = await owner.getItems(workspaceId, col.id);
    expect(items.some((i) => i.id === del.request.id)).toBe(false);
  });

  it('refuses malformed collections with a readable reason', async () => {
    const col = await loadCollection(demoDir);
    const items = await collectionToItems(col);
    const bad = async (mutate: (list: typeof items) => void) => {
      const copy = structuredClone(items);
      mutate(copy);
      return owner.putItems(workspaceId, col.id, copy).then(
        () => 'accepted',
        (e: SyncError) => `${e.status} ${e.code}: ${e.message}`,
      );
    };
    expect(await bad((l) => (l.find((i) => i.kind === 'request')!.fileName = '../../evil.yaml'))).toMatch(/^400 invalid_items: .*unsafe file name/);
    expect(await bad((l) => (l.find((i) => i.kind === 'request')!.parentId = '0190a3b4-0000-7000-8000-00000000dead'))).toMatch(/has no parent/);
    expect(await bad((l) => l.push({ ...l[1] }))).toMatch(/Two items have the id/);
    expect(await bad((l) => ((l.find((i) => i.kind === 'request')!.data as { method: string }).method = 'BREW'))).toMatch(/Unsupported method/);
    expect(await bad((l) => l.find((i) => i.kind === 'environment')!.parentId = l.find((i) => i.kind === 'folder')!.id)).toMatch(/cannot be inside a folder/);
    // The URL and the collection item must agree.
    await expect(owner.putItems(workspaceId, '0190a3b4-0000-7000-8000-000000000abc', items)).rejects.toThrow(/not the id in the URL/);
  });
});

describe('accounts and sign-in', () => {
  it('only the first user and invited people can sign up (invite mode)', async () => {
    await expect(s.client().register({ email: 'stranger@example.com', password: 'long enough' })).rejects.toMatchObject({ status: 403 });
    await expect(s.client().register({ email: 'owner@example.com', password: 'long enough' })).rejects.toMatchObject({ status: 403 });
    await expect(s.client().register({ email: 'not-an-email', password: 'long enough' })).rejects.toMatchObject({ status: 400 });
  });

  it('logs in case-insensitively, rejects wrong passwords, and logs out', async () => {
    const c = s.client();
    await expect(c.login('owner@example.com', 'wrong password')).rejects.toMatchObject({ status: 401, code: 'bad_credentials' });
    await c.login('OWNER@example.com', 'correct horse battery');
    expect((await c.me()).user.email).toBe('owner@example.com');
    await c.logout();
    await expect(s.client(c.token).me()).rejects.toMatchObject({ status: 401 });
    // The session's token is stored hashed, never as is.
    const stored = JSON.stringify(await s.db.query('select token_hash from sessions'));
    expect(stored).not.toContain(owner.token!);
  });

  it('open signup lets anyone register', async () => {
    const open = await (await import('./helpers.js')).startServer({ signup: 'open' });
    try {
      await open.client().register({ email: 'first@example.com', password: 'long enough' });
      await open.client().register({ email: 'second@example.com', password: 'long enough' });
      await expect(open.client().register({ email: 'SECOND@example.com', password: 'long enough' })).rejects.toMatchObject({ status: 409, code: 'email_taken' });
    } finally {
      await open.close();
    }
  });
});

describe('roles', () => {
  let viewer: SyncClient;
  let outsider: SyncClient;
  let colId: string;
  beforeAll(async () => {
    const inv = await owner.invite(workspaceId, 'vera@example.com', 'viewer');
    viewer = s.client();
    await viewer.register({ email: 'vera@example.com', password: 'veras password', inviteToken: inv.token });
    // An outsider: a member of another workspace only.
    const other = await owner.createWorkspace('Other');
    const inv2 = await owner.invite(other.id, 'otto@example.com', 'owner');
    outsider = s.client();
    await outsider.register({ email: 'otto@example.com', password: 'ottos password', inviteToken: inv2.token });
    colId = (await owner.listCollections(workspaceId))[0].id;
  });

  it('viewers read but cannot change; non-members see nothing', async () => {
    const { items } = await viewer.getItems(workspaceId, colId);
    expect(items.length).toBeGreaterThan(5);
    await expect(viewer.putItems(workspaceId, colId, items)).rejects.toMatchObject({ status: 403 });
    await expect(viewer.deleteCollection(workspaceId, colId)).rejects.toMatchObject({ status: 403 });
    await expect(viewer.invite(workspaceId, 'x@example.com')).rejects.toMatchObject({ status: 403 });
    await expect(outsider.getWorkspace(workspaceId)).rejects.toMatchObject({ status: 404 });
    await expect(outsider.getItems(workspaceId, colId)).rejects.toMatchObject({ status: 404 });
  });

  it('an invitation only works for its email address, and only once', async () => {
    const inv = await owner.invite(workspaceId, 'carol@example.com', 'editor');
    await expect(outsider.acceptInvitation(inv.token)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/carol@example.com/) });
    await expect(owner.invite(workspaceId, 'vera@example.com')).rejects.toMatchObject({ status: 409, code: 'already_member' });
  });

  it('a workspace always keeps an owner', async () => {
    const me = (await owner.me()).user;
    const call = (method: 'PATCH' | 'DELETE', p: string, body?: unknown) =>
      request(`${s.baseUrl}/api/workspaces/${workspaceId}${p}`, {
        method,
        headers: { authorization: `Bearer ${owner.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }).then(async (r) => ({ status: r.statusCode, body: (await r.body.json()) as { code?: string } }));
    expect(await call('PATCH', `/members/${me.id}`, { role: 'editor' })).toMatchObject({ status: 409, body: { code: 'last_owner' } });
    expect(await call('DELETE', `/members/${me.id}`)).toMatchObject({ status: 409, body: { code: 'last_owner' } });
  });
});

describe('live updates over WebSocket', () => {
  const connect = (token: string) =>
    new Promise<{ ws: WebSocket; next: (type: string) => Promise<Record<string, unknown>> }>((resolve, reject) => {
      const ws = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${token}` } });
      const queue: Record<string, unknown>[] = [];
      const waiting: { type: string; resolve: (m: Record<string, unknown>) => void }[] = [];
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        const i = waiting.findIndex((w) => w.type === msg.type);
        if (i >= 0) waiting.splice(i, 1)[0].resolve(msg);
        else queue.push(msg);
      });
      const next = (type: string) =>
        new Promise<Record<string, unknown>>((res, rej) => {
          const i = queue.findIndex((m) => m.type === type);
          if (i >= 0) return res(queue.splice(i, 1)[0]);
          waiting.push({ type, resolve: res });
          setTimeout(() => rej(new Error(`no ${type} message`)), 5000);
        });
      ws.on('open', () => resolve({ ws, next }));
      ws.on('error', reject);
    });

  it('members hear about changes in their workspace within a second', async () => {
    const { ws, next } = await connect(owner.token!);
    expect((await next('hello')).user).toMatchObject({ email: 'owner@example.com' });
    ws.send(JSON.stringify({ type: 'subscribe', workspaceId }));
    await next('subscribed');

    const root = await richCollection();
    const store = new FileStore();
    const col = await store.open(root);
    const req = flattenRequests(col.items)[1];
    await store.saveRequest({ ...req, request: { ...req.request, name: 'Create user (renamed)' } });
    const t0 = Date.now();
    const summary = await owner.uploadCollection(workspaceId, await loadCollection(root));
    const event = await next('collection.changed');
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(event).toMatchObject({ workspaceId, collectionId: col.id, version: summary.version, by: { name: 'Olivia Owner' } });
    ws.close();
  });

  it('refuses unknown tokens and workspaces you are not in', async () => {
    const bad = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/api/ws?token=nope`);
    const code = await new Promise<number>((r) => bad.on('close', (c) => r(c)));
    expect(code).toBe(4001);

    const other = s.client();
    await other.login('otto@example.com', 'ottos password');
    const { ws, next } = await connect(other.token!);
    ws.send(JSON.stringify({ type: 'subscribe', workspaceId }));
    expect(await next('error')).toMatchObject({ message: 'No such workspace' });
    ws.close();
  });

  it('someone removed from a workspace stops getting its updates', async () => {
    const inv = await owner.invite(workspaceId, 'rita@example.com', 'editor');
    const rita = s.client();
    const me = await rita.register({ email: 'rita@example.com', password: 'ritas password', inviteToken: inv.token });
    const { ws, next } = await connect(rita.token!);
    ws.send(JSON.stringify({ type: 'subscribe', workspaceId }));
    await next('subscribed');
    await request(`${s.baseUrl}/api/workspaces/${workspaceId}/members/${me.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${owner.token}` } });
    expect(await next('workspace.removed')).toMatchObject({ workspaceId, reason: 'You were removed from the workspace' });
    ws.close();
  });
});
