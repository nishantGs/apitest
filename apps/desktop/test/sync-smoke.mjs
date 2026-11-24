// Sync smoke test (M11): drives the built Electron app against a real sync
// server (in-memory PGlite) and a fake Google (OpenID Connect) provider.
//
//   npm run build && npm run test:sync -w @apitest/desktop
//
// The system browser is replaced by this script: shell.openExternal is
// patched in the main process to record the URL, which the script then
// follows like a browser would (provider → server callback → /signed-in).
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import WebSocket from 'ws';
import { buildApp } from '../../server/dist/app.js';
import { migrate, openPglite } from '../../server/dist/db.js';
import { SyncClient, itemHashes, writeItemsToFolder, writeSyncLink } from '../../../packages/core/dist/index.js';
import { startFakeOidc } from '../../server/test/fake-oidc.mjs';

const here = import.meta.dirname;
const appDir = path.resolve(here, '..');
const shots = process.env.SMOKE_SCREENSHOTS;
const tmp = await mkdtemp(path.join(tmpdir(), 'apitest-sync-smoke-'));
const userData = path.join(tmp, 'user-data');
await mkdir(userData, { recursive: true });

// ----- server + fake Google -----
const idp = await startFakeOidc();
const db = await openPglite();
await migrate(db);
const config = {
  port: 0,
  host: '127.0.0.1',
  publicUrl: 'http://placeholder',
  signup: 'invite',
  oidc: [{ id: 'google', name: 'Google', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }],
  oidcReturnUrls: [],
  bodyLimit: 50 * 1024 * 1024,
  sessionDays: 30,
  logLevel: 'warn',
};
const server = await buildApp({ db, config });
await server.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${server.server.address().port}`;
config.publicUrl = base;

// The team lead: first account (password), a workspace, invitations for Ada (Google) and Grace (password).
const lead = new SyncClient(base);
await lead.register({ email: 'lead@example.com', password: 'lead password', name: 'Lead' });
const ws = await lead.createWorkspace('QA team');
const adaInvite = await lead.invite(ws.id, 'ada@example.com', 'editor');
const graceInvite = await lead.invite(ws.id, 'grace@example.com', 'viewer');

// ----- the app -----
const app = await electron.launch({ args: [appDir], cwd: appDir, env: { ...process.env, APITEST_USER_DATA: userData, ELECTRON_RENDERER_URL: '' } });
const page = await app.firstWindow();
page.on('pageerror', (err) => console.error('\n[renderer error]', err));
const ui = (sel, opts) => page.locator(sel, opts);

await app.evaluate(({ shell }) => {
  globalThis.__opened = [];
  shell.openExternal = async (url) => void globalThis.__opened.push(url);
});

/** Plays the browser: follows the URL the app opened until the server's /signed-in page. */
async function browse(url) {
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetch(url, { redirect: 'manual' });
    if (res.status !== 302) throw new Error(`${url} answered ${res.status}: ${await res.text()}`);
    url = new URL(res.headers.get('location'), url).toString();
    if (url.startsWith(`${base}/signed-in`)) return (await fetch(url)).text();
  }
  throw new Error('too many redirects');
}

let step = 0;
async function check(name, fn) {
  step++;
  process.stdout.write(`${String(step).padStart(2)}. ${name} ... `);
  await fn();
  console.log('ok');
  if (shots) await page.screenshot({ path: path.join(shots, `sync-${String(step).padStart(2, '0')}-${name.replace(/\W+/g, '-')}.png`) });
}

const dialog = () => ui('[role=dialog][aria-label="Account · Sync server"]');

try {
  await check('welcome screen offers sign-in', async () => {
    await ui('button[aria-label=Account]', { hasText: 'Sign in' }).click();
    await dialog().waitFor();
  });

  await check('a wrong server address is explained', async () => {
    await ui('input[aria-label="Server address"]').fill('http://127.0.0.1:9');
    await ui('button', { hasText: 'Connect' }).click();
    await ui('[role=alert]', { hasText: 'Could not reach the server' }).waitFor();
  });

  await check('connecting shows the server’s sign-in options', async () => {
    await ui('input[aria-label="Server address"]').fill(`${base}/`);
    await ui('button', { hasText: 'Connect' }).click();
    await ui('.account-server-line .mono', { hasText: base }).waitFor();
    await ui('button.provider-btn', { hasText: 'Sign in with Google' }).waitFor();
  });

  await check('Sign in with Google: browser opens, the app picks up the result', async () => {
    idp.user = { sub: 'g-ada', email: 'ada@example.com', email_verified: true, name: 'Ada Lovelace' };
    await ui('button.provider-btn', { hasText: 'Google' }).click();
    await ui('.account-waiting', { hasText: 'Finish signing in in your browser' }).waitFor();
    let opened = [];
    for (let i = 0; i < 50 && !opened.length; i++) {
      opened = await app.evaluate(() => globalThis.__opened);
      if (!opened.length) await page.waitForTimeout(100);
    }
    assert.equal(opened.length, 1);
    assert.ok(opened[0].startsWith(idp.issuer), 'opens the provider, not a URL with a token');
    assert.match(await browse(opened[0]), /You are signed in/);
    await ui('.account-user .account-name', { hasText: 'Ada Lovelace' }).waitFor();
    await ui('button[aria-label=Account]', { hasText: 'Ada Lovelace' }).waitFor();
  });

  await check('the session token is stored encrypted, never in plain text', async () => {
    const stored = JSON.parse(await readFile(path.join(userData, 'account.json'), 'utf8'));
    assert.equal(stored.server, base);
    assert.equal(stored.user.email, 'ada@example.com');
    if (process.platform === 'win32') assert.equal(stored.encrypted, true);
    // The renderer never sees it either.
    const info = await page.evaluate(() => window.api.getAccount());
    assert.equal(JSON.stringify(info).includes(stored.token), false);
    assert.equal('token' in info, false);
  });

  await check('a failed Google sign-in shows why', async () => {
    await ui('button', { hasText: 'Sign out' }).click();
    await ui('button.provider-btn', { hasText: 'Google' }).waitFor();
    idp.user = { sub: 'g-mallory', email: 'mallory@example.com', email_verified: true };
    await app.evaluate(() => (globalThis.__opened = []));
    await ui('button.provider-btn', { hasText: 'Google' }).click();
    await ui('.account-waiting').waitFor();
    let opened = [];
    for (let i = 0; i < 50 && !opened.length; i++) {
      opened = await app.evaluate(() => globalThis.__opened);
      if (!opened.length) await page.waitForTimeout(100);
    }
    assert.match(await browse(opened[0]), /Sign-in failed/);
    await ui('[role=alert]', { hasText: 'only creates accounts for people who were invited' }).waitFor();
  });

  await check('cancel stops waiting for the browser', async () => {
    await ui('button.provider-btn', { hasText: 'Google' }).click();
    await ui('.account-waiting').waitFor();
    await ui('.account-waiting button', { hasText: 'Cancel' }).click();
    await ui('.account-waiting').waitFor({ state: 'detached' });
    await ui('button.provider-btn', { hasText: 'Google' }).waitFor();
  });

  await check('wrong password is refused', async () => {
    await ui('input[aria-label=Email]').fill('lead@example.com');
    await ui('input[aria-label=Password]').fill('not the password');
    await ui('.account-form button.primary', { hasText: 'Sign in' }).click();
    await ui('[role=alert]', { hasText: 'Wrong email or password' }).waitFor();
  });

  await check('create an account with an invitation link', async () => {
    await ui('.segmented button', { hasText: 'Create account' }).click();
    await ui('input[aria-label=Name]').fill('Grace Hopper');
    await ui('input[aria-label=Email]').fill('grace@example.com');
    await ui('input[aria-label=Password]').fill('graces password');
    await ui('input[aria-label="Invitation link"]').fill(graceInvite.url);
    await ui('.account-form button.primary', { hasText: 'Create account' }).click();
    await ui('.account-user .account-name', { hasText: 'Grace Hopper' }).waitFor();
    const { members } = await lead.getWorkspace(ws.id);
    // Ada is in already: her Google sign-in (step 4) proved her email, so her invitation was accepted (M11c).
    assert.deepEqual(
      members.map((m) => [m.email, m.role]),
      [
        ['lead@example.com', 'owner'],
        ['ada@example.com', 'editor'],
        ['grace@example.com', 'viewer'],
      ],
    );
  });

  await check('sign-in survives a restart; sign out ends the session on the server', async () => {
    await ui('.modal-footer button', { hasText: 'Close' }).click();
    await page.reload();
    await ui('button[aria-label=Account]', { hasText: 'Grace Hopper' }).waitFor();
    const before = Number((await db.query('select count(*)::int as n from sessions'))[0].n);
    await ui('button[aria-label=Account]').click();
    await ui('button', { hasText: 'Sign out' }).click();
    await ui('button.provider-btn', { hasText: 'Google' }).waitFor();
    const after = Number((await db.query('select count(*)::int as n from sessions'))[0].n);
    assert.equal(after, before - 1);
    const stored = JSON.parse(await readFile(path.join(userData, 'account.json'), 'utf8'));
    assert.deepEqual(stored, { server: base });
  });

  // ---------- step 3: workspaces ----------
  const demo = path.join(tmp, 'demo');
  await cp(path.resolve(here, '../../../examples/demo-collection'), demo, { recursive: true });
  const sharedParent = path.join(tmp, 'shared');
  await mkdir(sharedParent, { recursive: true });
  /** The next folder dialog answers with this folder. */
  const pickFolder = (dir) =>
    app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, dir);
  const wsDialog = () => ui('[role=dialog][aria-label="Workspaces"]');
  const openWorkspaces = async () => {
    await ui('button.workspaces-btn').click();
    await wsDialog().waitFor();
  };
  const closeWorkspaces = async () => {
    await wsDialog().locator('.modal-header button[title=Close]').click();
    await wsDialog().waitFor({ state: 'detached' });
  };

  await check('Ada signs in with Google: her pending invitation is accepted by itself (M11c)', async () => {
    // The Account dialog is still open after signing out in the last step.
    if (!(await dialog().count())) await ui('button[aria-label=Account]').click();
    idp.user = { sub: 'g-ada', email: 'ada@example.com', email_verified: true, name: 'Ada Lovelace' };
    await app.evaluate(() => (globalThis.__opened = []));
    await ui('button.provider-btn', { hasText: 'Google' }).click();
    let opened = [];
    for (let i = 0; i < 50 && !opened.length; i++) {
      opened = await app.evaluate(() => globalThis.__opened);
      if (!opened.length) await page.waitForTimeout(100);
    }
    await browse(opened[0]);
    await ui('.account-user .account-name', { hasText: 'Ada Lovelace' }).waitFor();
    await ui('.modal-footer button', { hasText: 'Close' }).click();

    // Google vouches for ada@example.com, so the pending invitation needs no link.
    await openWorkspaces();
    await ui('.ws-item', { hasText: 'My Workspace' }).locator('.role-chip', { hasText: 'Only you' }).waitFor();
    await ui('.ws-item', { hasText: 'QA team' }).click();
    await ui('.ws-title .role-chip', { hasText: 'Editor' }).waitFor();
    assert.ok((await lead.listInvitations(ws.id)).find((i) => i.id === (adaInvite.added ? '' : adaInvite.invitation.id)).acceptedAt);
    await closeWorkspaces();
  });

  await check('upload the open collection to the workspace', async () => {
    await pickFolder(demo);
    await ui('.welcome-card', { hasText: 'Open or create' }).click();
    await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
    await ui('button.workspaces-btn', { hasText: 'Workspaces' }).waitFor();
    await openWorkspaces();
    await ui('.ws-item', { hasText: 'QA team' }).click();
    await ui('.ws-upload button.primary', { hasText: 'Upload “Demo API” here' }).click();
    await ui('.toast', { hasText: 'Uploaded "Demo API" to QA team' }).waitFor();
    await ui('.ws-collections li', { hasText: 'Demo API' }).locator('text=Open now').waitFor();
    const [remote] = await lead.listCollections(ws.id);
    assert.equal(remote.name, 'Demo API');
    assert.ok(remote.items > 5);
    const link = JSON.parse(await readFile(path.join(demo, '.apitest', 'sync.json'), 'utf8'));
    assert.equal(link.workspaceId, ws.id);
    assert.equal(link.version, remote.version);
    // Secrets stay local: secret variables are uploaded without a value.
    const { items } = await lead.getItems(ws.id, remote.id);
    const env = items.find((i) => i.kind === 'environment');
    assert.ok(env.data.variables.every((v) => !v.secret || !('value' in v)));
    await closeWorkspaces();
    await ui('button.workspaces-btn.linked', { hasText: '☁ QA team' }).waitFor();
  });

  await check('a teammate’s upload lands in the open folder by itself (auto-sync)', async () => {
    const [remote] = await lead.listCollections(ws.id);
    const { items } = await lead.getItems(ws.id, remote.id);
    const login = items.find((i) => i.kind === 'request' && i.name === 'Login');
    login.data.name = login.name = 'Login (lead)';
    await lead.putItems(
      ws.id,
      remote.id,
      items.map(({ version, updatedAt, updatedBy, ...it }) => it),
    );
    await ui('.toast', { hasText: "Lead's changes arrived: 1 file updated" }).waitFor({ timeout: 10_000 });
    await ui('.tree-row.request', { hasText: 'Login (lead)' }).waitFor();
    assert.match(await readFile(path.join(demo, '01-login.yaml'), 'utf8'), /name: Login \(lead\)/);
  });

  await check('open the shared collection into a new linked folder', async () => {
    const [remote] = await lead.listCollections(ws.id);
    await openWorkspaces();
    // The open folder is that collection already ("Open now"); Open… makes a new linked copy.
    await ui('.ws-collections li', { hasText: 'Demo API' }).locator('text=Open now').waitFor();
    await closeWorkspaces();
    await pickFolder(sharedParent);
    const root = await page.evaluate(([wid, cid]) => window.api.openWorkspaceCollection(wid, cid), [ws.id, remote.id]);
    assert.equal(path.dirname(root), sharedParent);
    assert.ok(existsSync(path.join(root, 'collection.yaml')));
    const link = JSON.parse(await readFile(path.join(root, '.apitest', 'sync.json'), 'utf8'));
    assert.equal(link.collectionId, remote.id);
    assert.equal(link.version, remote.version);
  });

  await check('a new workspace: Ada is owner, invites and withdraws an invitation', async () => {
    await openWorkspaces();
    await ui('button.link-btn', { hasText: '+ New workspace' }).click();
    await ui('input[aria-label="Workspace name"]').fill('Payments squad');
    await ui('.ws-inline-form button', { hasText: 'Create' }).click();
    await ui('.ws-item.active', { hasText: 'Payments squad' }).waitFor();
    await ui('.ws-title .role-chip', { hasText: 'Owner' }).waitFor();
    // Henry has no account yet: he gets an invitation (a link to send: this server has no mail set up).
    await ui('input[aria-label="Email to invite"]').fill('henry@example.com');
    await ui('select[aria-label="Role for the invitation"]').selectOption('viewer');
    await ui('.ws-invite button', { hasText: 'Invite' }).click();
    const url = await ui('input[aria-label="Invitation link to send"]').inputValue();
    assert.ok(url.startsWith(`${base}/invite/`));
    await ui('.ws-invitations li', { hasText: 'henry@example.com' }).waitFor();
    if (shots) await page.screenshot({ path: path.join(shots, 'sync-workspaces-dialog.png') });
    await ui('.ws-invitations li button', { hasText: 'Withdraw' }).click();
    await ui('.ws-invitations li').waitFor({ state: 'detached' });
    // Grace used an invitation link before, so her email is proven: she is added at once, no link.
    await ui('input[aria-label="Email to invite"]').fill('grace@example.com');
    await ui('.ws-invite button', { hasText: 'Invite' }).click();
    await ui('[aria-label="Invitation result"]', { hasText: 'grace@example.com can open “Payments squad” now' }).waitFor();
    await ui('.ws-members li', { hasText: 'grace@example.com' }).waitFor();
    await closeWorkspaces();
  });

  await check('a viewer sees the workspace but cannot upload', async () => {
    const ada = (await lead.getWorkspace(ws.id)).members.find((m) => m.email === 'ada@example.com');
    await lead.setMemberRole(ws.id, ada.userId, 'viewer');
    await openWorkspaces();
    await ui('.ws-item', { hasText: 'QA team' }).click();
    await ui('.ws-title .role-chip', { hasText: 'Viewer' }).waitFor();
    await ui('.ws-collections li', { hasText: 'Demo API' }).waitFor();
    assert.equal(await ui('.ws-upload').count(), 0);
    const res = await page.evaluate(([root, wid]) => window.api.uploadToWorkspace(root, wid).then(() => 'uploaded', (e) => e.message), [demo, ws.id]);
    assert.match(res, /viewers can.t upload/);
    await closeWorkspaces();
  });

  // ---------- steps 4 and 8: changes arrive and leave by themselves ----------
  const banner = () => ui('.sync-banner');
  /** The lead saves one request on the server (item-level, as another app would). */
  const leadRenames = async (from, to) => {
    const [remote] = await lead.listCollections(ws.id);
    const { items } = await lead.getItems(ws.id, remote.id);
    const { version, updatedAt, updatedBy, ...it } = items.find((i) => i.kind === 'request' && i.name === from);
    it.name = it.data.name = to;
    return (await lead.putItem(ws.id, remote.id, it)).collection;
  };
  /** Waits until the server has a request with this name. */
  const serverHas = async (name) => {
    for (let i = 0; i < 50; i++) {
      const [remote] = await lead.listCollections(ws.id);
      const { items } = await lead.getItems(ws.id, remote.id);
      if (items.some((x) => x.kind === 'request' && x.name === name)) return;
      await page.waitForTimeout(100);
    }
    throw new Error(`the server never got "${name}"`);
  };

  await check('a teammate’s changes arrive with a deleted request, and local secrets stay', async () => {
    const localFile = path.join(demo, '.apitest', 'local.yaml');
    await mkdir(path.dirname(localFile), { recursive: true });
    const [remote0] = await lead.listCollections(ws.id);
    const env = (await lead.getItems(ws.id, remote0.id)).items.find((i) => i.kind === 'environment');
    const localYaml = `environments:\n  ${env.id}:\n    password: s3cret-local\n`;
    await writeFile(localFile, localYaml, 'utf8');

    const { items } = await lead.getItems(ws.id, remote0.id);
    const del = items.find((i) => i.kind === 'request' && i.name === 'Delete user');
    await lead.changeItems(ws.id, remote0.id, { delete: [del.id] });
    const remote = await leadRenames('Login (lead)', 'Login v2');
    await ui('.tree-row.request', { hasText: 'Login v2' }).waitFor({ timeout: 10_000 });
    await ui('.tree-row.request', { hasText: 'Delete user' }).waitFor({ state: 'detached' });
    assert.equal(existsSync(path.join(demo, 'users', '04-delete-user.yaml')), false);
    assert.equal(await readFile(localFile, 'utf8'), localYaml, 'local values untouched');
    for (let i = 0; i < 30; i++) {
      const link = JSON.parse(await readFile(path.join(demo, '.apitest', 'sync.json'), 'utf8'));
      if (link.version === remote.version) break;
      await page.waitForTimeout(100);
    }
    assert.equal(JSON.parse(await readFile(path.join(demo, '.apitest', 'sync.json'), 'utf8')).version, remote.version);
    assert.equal(await banner().count(), 0, 'no Reload prompt: it was applied');
  });

  await check('a save here is shared at once, as that one request', async () => {
    const ada = (await lead.getWorkspace(ws.id)).members.find((m) => m.email === 'ada@example.com');
    await lead.setMemberRole(ws.id, ada.userId, 'editor');
    const [before] = await lead.listCollections(ws.id);
    await ui('.tree-row.request', { hasText: 'Get user' }).click();
    await ui('input[aria-label="Request name"]').fill('Get user (Ada)');
    await page.keyboard.press('Control+s');
    await serverHas('Get user (Ada)');
    const changes = await lead.changesSince(ws.id, before.id, before.version);
    assert.deepEqual(
      changes.items.map((i) => i.name),
      ['Get user (Ada)'],
    );
    assert.equal(await banner().count(), 0);
  });

  await check('an edit here and a teammate’s edit to another request both survive', async () => {
    await ui('.tree-row.request', { hasText: 'Create user' }).click();
    await ui('input[aria-label="Request name"]').fill('Create user (Ada)');
    await page.keyboard.press('Control+s');
    await leadRenames('List users', 'List users (lead)');
    await serverHas('Create user (Ada)');
    await serverHas('List users (lead)');
    await ui('.tree-row.request', { hasText: 'List users (lead)' }).waitFor({ timeout: 10_000 });
    await ui('.tree-row.request', { hasText: 'Create user (Ada)' }).waitFor();
  });

  // ---------- step 9: edit locks in the app ----------
  /** The lead's app, as far as locks go: a WebSocket that can lock, unlock and wait for news. */
  const leadSocket = async () => {
    const sock = new WebSocket(`${base.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${lead.token}` } });
    const queue = [];
    const waiters = [];
    sock.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      const i = waiters.findIndex((w) => w.match(m));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
      else queue.push(m);
    });
    await new Promise((r) => sock.on('open', r));
    const next = (match, ms = 10_000) =>
      new Promise((resolve, reject) => {
        const i = queue.findIndex(match);
        if (i >= 0) return resolve(queue.splice(i, 1)[0]);
        waiters.push({ match, resolve });
        setTimeout(() => reject(new Error('no matching message')), ms);
      });
    sock.send(JSON.stringify({ type: 'subscribe', workspaceId: ws.id }));
    await next((m) => m.type === 'subscribed');
    return { sock, next };
  };
  const requestId = async (name) => {
    const [remote] = await lead.listCollections(ws.id);
    const { items } = await lead.getItems(ws.id, remote.id);
    const it = items.find((i) => i.kind === 'request' && i.name === name);
    return { remote, item: it };
  };

  await check('a request the lead is editing shows 🔒 Lead and opens read-only', async () => {
    const { remote, item } = await requestId('List users (lead)');
    const l = await leadSocket();
    l.sock.send(JSON.stringify({ type: 'lock', workspaceId: ws.id, collectionId: remote.id, itemId: item.id }));
    await l.next((m) => m.type === 'lock.ok');
    const row = ui('.tree-row.request', { hasText: 'List users (lead)' });
    await row.locator('.lock-tag', { hasText: 'Lead' }).waitFor({ timeout: 10_000 });
    await row.click();
    await ui('.lock-notice', { hasText: 'Lead is editing this request' }).waitFor();
    assert.equal(await page.evaluate(() => document.querySelector('.request-editor .tab-body').inert), true);
    assert.equal(await page.evaluate(() => document.querySelector('.request-editor .request-title').inert), true);
    assert.equal(await ui('.url-bar button', { hasText: 'Save' }).isDisabled(), true);
    assert.equal(await ui('.url-bar button', { hasText: 'Send' }).isDisabled(), false, 'reading and sending stay possible');

    l.sock.send(JSON.stringify({ type: 'unlock', workspaceId: ws.id, collectionId: remote.id, itemId: item.id }));
    await ui('.lock-notice').waitFor({ state: 'detached', timeout: 10_000 });
    assert.equal(await row.locator('.lock-tag').count(), 0);
    assert.equal(await page.evaluate(() => document.querySelector('.request-editor .tab-body').inert), false);
    l.sock.close();
  });

  await check('editing takes the lock: the lead can’t save over it until Ada has saved', async () => {
    const { remote, item } = await requestId('Create user (Ada)');
    const l = await leadSocket();
    // A step before saved this very request; its lock is let go 1.5 s after the save (so the save goes first),
    // and editing again within that time would rightly keep it. Wait until it has gone.
    const held = (await l.next((m) => m.type === 'locks')).locks.map((x) => x.itemId);
    for (const id of held) await l.next((m) => m.type === 'lock.changed' && m.itemId === id && m.holder === null);
    await ui('.tree-row.request', { hasText: 'Create user (Ada)' }).click();
    await ui('input[aria-label="Request name"]').fill('Create user (Ada 2)');
    const taken = await l.next((m) => m.type === 'lock.changed' && m.itemId === item.id && m.holder);
    assert.equal(taken.holder.name, 'Ada Lovelace');

    const { version, updatedAt, updatedBy, ...theirs } = item;
    theirs.name = theirs.data.name = 'Create user (lead)';
    await assert.rejects(lead.putItem(ws.id, remote.id, theirs), (err) => err.status === 423 && /^Ada Lovelace is editing “Create user \(Ada\)”/.test(err.message));

    await page.keyboard.press('Control+s');
    await serverHas('Create user (Ada 2)');
    // The lock goes a moment after the save has gone up; then the lead's save is accepted.
    await l.next((m) => m.type === 'lock.changed' && m.itemId === item.id && m.holder === null);
    await lead.putItem(ws.id, remote.id, theirs);
    await ui('.tree-row.request', { hasText: 'Create user (lead)' }).waitFor({ timeout: 10_000 });
    l.sock.close();
  });

  // ---------- step 10: two apps on one workspace ----------
  // The lead's own app, next to Ada's: signed in (a plain-text token is accepted, as on a machine without
  // a keyring) and with a linked copy of the shared collection open.
  const leadData = path.join(tmp, 'lead-user-data');
  const leadRoot = path.join(tmp, 'lead-demo');
  await mkdir(leadData, { recursive: true });
  {
    const [remote] = await lead.listCollections(ws.id);
    const { collection, items } = await lead.getItems(ws.id, remote.id);
    await writeItemsToFolder(leadRoot, items);
    await writeSyncLink(leadRoot, { server: base, workspaceId: ws.id, collectionId: remote.id, version: collection.version, syncedAt: '', items: itemHashes(items) });
    const me = (await lead.me()).user;
    await writeFile(path.join(leadData, 'account.json'), JSON.stringify({ server: base, user: me, token: lead.token, encrypted: false }));
    await writeFile(path.join(leadData, 'settings.json'), JSON.stringify({ lastCollection: leadRoot }));
  }
  const app2 = await electron.launch({ args: [appDir], cwd: appDir, env: { ...process.env, APITEST_USER_DATA: leadData, ELECTRON_RENDERER_URL: '' } });
  const page2 = await app2.firstWindow();
  page2.on('pageerror', (err) => console.error('\n[lead app error]', err));
  const ui2 = (sel, opts) => page2.locator(sel, opts);
  await ui2('.collection-name', { hasText: 'Demo API' }).waitFor();
  await ui2('button.workspaces-btn.linked', { hasText: 'QA team' }).waitFor();
  /** Renames the request in one app (Ctrl+S) and returns ms until the other app's sidebar shows it. */
  const renameAndTime = async (from, to, editor, other) => {
    await editor.locator('.tree-row.request', { hasText: from }).click();
    await editor.locator('input[aria-label="Request name"]').fill(to);
    const t0 = Date.now();
    await editor.keyboard.press('Control+s');
    await other.locator('.tree-row.request', { hasText: to }).waitFor({ timeout: 10_000 });
    return Date.now() - t0;
  };

  try {
    await check('two apps: each sees the other’s save within a moment', async () => {
      const aToLead = await renameAndTime('Login v2', 'Login (two apps)', page, page2);
      const leadToA = await renameAndTime('List users (lead)', 'List users (two apps)', page2, page);
      console.log(`\n    (Ada → lead ${aToLead} ms, lead → Ada ${leadToA} ms)`);
      // Saving waits 0.4 s to gather edits; the rest is the server round trip and the file watcher.
      assert.ok(aToLead < 3000 && leadToA < 3000, `too slow: ${aToLead} / ${leadToA} ms`);
    });

    await check('two apps: a request the lead is editing is locked for Ada, with the lead’s name', async () => {
      await page2.locator('.tree-row.request', { hasText: 'Get user (Ada)' }).click();
      await page2.locator('input[aria-label="Request name"]').fill('Get user (lead editing)');
      // Ada's app: the lock shows in the sidebar and in the editor, which is read-only.
      const row = ui('.tree-row.request', { hasText: 'Get user (Ada)' });
      await row.locator('.lock-tag', { hasText: 'Lead' }).waitFor({ timeout: 10_000 });
      await row.click();
      await ui('.lock-notice', { hasText: 'Lead is editing this request' }).waitFor();
      assert.equal(await ui('.url-bar button', { hasText: 'Save' }).isDisabled(), true);
      // A save that reaches the server anyway (a change made outside the app) is refused with the name and kept.
      const file = path.join(demo, 'users', '02-get-user.yaml');
      await writeFile(file, (await readFile(file, 'utf8')).replace('name: Get user (Ada)', 'name: Get user (outside edit)'), 'utf8');
      await ui('[aria-label="Changes not shared yet"]', { hasText: 'Lead is editing “Get user (Ada)” right now' }).waitFor({ timeout: 10_000 });

      // The lead saves: his version wins (he held the lock), the lock goes, and Ada's app gets his change.
      await page2.keyboard.press('Control+s');
      await row.locator('.lock-tag').waitFor({ state: 'detached', timeout: 10_000 });
      await ui('.lock-notice').waitFor({ state: 'detached' });
      // Ada's held-back edit is sent once the lock is gone (last writer wins), so it ends up on both sides.
      await ui('.tree-row.request', { hasText: 'Get user (outside edit)' }).waitFor({ timeout: 10_000 });
      await ui('[aria-label="Changes not shared yet"]').waitFor({ state: 'detached', timeout: 10_000 });
      await ui2('.tree-row.request', { hasText: 'Get user (outside edit)' }).waitFor({ timeout: 10_000 });
    });

    // ---------- M12: presence and team runs, between the two apps ----------
    await check('presence: each app shows who views which request', async () => {
      await ui('.tree-row.request', { hasText: 'Login (two apps)' }).click();
      // The lead's sidebar: Ada's initial on that request, and in the collection header.
      const leadRow = ui2('.tree-row.request', { hasText: 'Login (two apps)' });
      await leadRow.locator('.faces[aria-label="Ada Lovelace is viewing this request"]').waitFor({ timeout: 10_000 });
      await ui2('.sidebar-header .faces[aria-label="Ada Lovelace is in this collection"]').waitFor();
      // The lead opens it too: Ada's editor says so.
      await leadRow.click();
      await ui('.also-here', { hasText: 'Also here: Lead' }).waitFor({ timeout: 10_000 });
      // Ada moves on: the lead's row clears.
      await ui('.tree-row.request', { hasText: 'Create user (lead)' }).click();
      await leadRow.locator('.faces').waitFor({ state: 'detached', timeout: 10_000 });
      await ui2('.tree-row.request', { hasText: 'Create user (lead)' }).locator('.faces', { hasText: 'A' }).waitFor({ timeout: 10_000 });
    });

    await check('team runs: a run in Ada’s app appears under Team runs in the lead’s', async () => {
      await ui('.view-switch button', { hasText: 'Runner' }).click();
      const shareBox = ui('.runner label.check', { hasText: 'Share results with QA team' }).locator('input');
      assert.equal(await shareBox.isChecked(), true, 'on by default for a shared collection');
      await ui2('.view-switch button', { hasText: 'Runner' }).click();
      await ui2('.team-runs').waitFor();
      // No demo API runs here, so the requests fail: a failing run is shared like any other.
      await ui('.runner button.primary', { hasText: 'Run' }).click();
      await ui('.run-summary').waitFor({ timeout: 30_000 });
      await ui('.runner p.muted', { hasText: 'Results shared with QA team' }).waitFor({ timeout: 10_000 });
      const row = ui2('.team-runs li', { hasText: 'Ada Lovelace' }).first();
      await row.waitFor({ timeout: 10_000 });
      await row.locator('.run-row').click();
      await row.locator('.team-run-failure').first().waitFor();
      // What was stored: no bodies or headers.
      const [remote] = await lead.listCollections(ws.id);
      const [stored] = await lead.listRuns(ws.id, remote.id);
      const full = await lead.getRun(ws.id, remote.id, stored.id);
      assert.equal(full.by.name, 'Ada Lovelace');
      assert.ok(full.run.results.length > 0);
      assert.ok(full.run.results.every((r) => !('headers' in r) && !('body' in r)));
      await ui('.view-switch button', { hasText: 'Request' }).click();
      await ui2('.view-switch button', { hasText: 'Request' }).click();
    });
  } finally {
    await Promise.race([app2.close().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
  }

  await check('presence: closing the lead’s app clears his initials', async () => {
    await ui('.tree-row .faces').waitFor({ state: 'detached', timeout: 10_000 });
    await ui('.sidebar-header .faces').waitFor({ state: 'detached' });
  });

  await check('a deleted collection is announced; the files stay', async () => {
    const [remote] = await lead.listCollections(ws.id);
    await lead.deleteCollection(ws.id, remote.id);
    await banner().locator('text=Lead deleted this collection from QA team').waitFor({ timeout: 10_000 });
    await banner().locator('button', { hasText: 'OK' }).click();
    assert.ok(existsSync(path.join(demo, 'collection.yaml')));
  });

  // ---------- M11c: sharing like Postman ----------
  page.on('dialog', (d) => void d.accept());
  const shareDialog = () => ui('[role=dialog][aria-label^="Share “"]');
  const shareCopy = path.join(tmp, 'share-demo');
  await cp(path.resolve(here, '../../../examples/demo-collection'), shareCopy, { recursive: true });
  let checkoutId;

  await check('Share: the open collection goes into a new team workspace from the Share button', async () => {
    await pickFolder(shareCopy);
    await ui('.topbar button', { hasText: 'Open…' }).click();
    await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
    await ui('.share-btn', { hasText: 'Share' }).click();
    await shareDialog().waitFor();
    await ui('select[aria-label="Team workspace"]').selectOption('__new__');
    await ui('input[aria-label="New workspace name"]').fill('Checkout team');
    await shareDialog().locator('button.primary', { hasText: 'Share' }).click();
    await ui('.share-where', { hasText: 'Shared in Checkout team' }).waitFor();
    checkoutId = JSON.parse(await readFile(path.join(shareCopy, '.apitest', 'sync.json'), 'utf8')).workspaceId;
    const shared = await page.evaluate(() => window.api.listShared());
    const checkout = shared.find((w) => w.id === checkoutId);
    assert.equal(checkout.name, 'Checkout team');
    assert.equal(checkout.role, 'owner');
    assert.deepEqual(
      checkout.collections.map((c) => [c.name, c.localRoot]),
      [['Demo API', shareCopy]],
    );
  });

  let leadLink;
  await check('Share: invite the lead by email from the same dialog', async () => {
    // The lead's password account was never proven, so he gets an invitation (a link here: no mail server).
    await shareDialog().locator('input[aria-label="Email to invite"]').fill('lead@example.com');
    await shareDialog().locator('.ws-invite button', { hasText: 'Invite' }).click();
    leadLink = await shareDialog().locator('input[aria-label="Invitation link to send"]').inputValue();
    assert.ok(leadLink.startsWith(`${base}/invite/`));
    await shareDialog().locator('.modal-footer button', { hasText: 'Done' }).click();
    await ui('.share-btn.shared', { hasText: '☁ Share' }).waitFor();
    // The sidebar's Shared list shows it, marked as open.
    await ui('.shared-panel .shared-col.selected', { hasText: 'Demo API' }).waitFor();
  });

  await check('My Workspace: keep a collection for yourself, then move it to the team', async () => {
    const scratch = path.join(tmp, 'Scratch requests');
    await mkdir(scratch);
    await pickFolder(scratch);
    await ui('.topbar button', { hasText: 'Open…' }).click();
    await ui('.collection-name', { hasText: 'Scratch requests' }).waitFor();
    await ui('.share-btn').click();
    await shareDialog().locator('button', { hasText: 'Keep in My Workspace' }).click();
    await shareDialog().locator('text=only you can see it').waitFor();
    const mine = (await page.evaluate(() => window.api.listShared())).find((w) => w.personal);
    assert.deepEqual(
      mine.collections.map((c) => c.name),
      ['Scratch requests'],
    );
    // Move it to the Checkout team.
    await ui('select[aria-label="Team workspace"]').selectOption(checkoutId);
    await shareDialog().locator('button.primary', { hasText: 'Move and share' }).click();
    await ui('.share-where', { hasText: 'Shared in Checkout team' }).waitFor();
    const after = await page.evaluate(() => window.api.listShared());
    assert.deepEqual(after.find((w) => w.personal).collections, []);
    assert.deepEqual(after.find((w) => w.id === checkoutId).collections.map((c) => c.name).sort(), ['Demo API', 'Scratch requests']);
    const link = JSON.parse(await readFile(path.join(scratch, '.apitest', 'sync.json'), 'utf8'));
    assert.equal(link.workspaceId, checkoutId);
    await shareDialog().locator('.modal-footer button', { hasText: 'Done' }).click();
  });

  await check('a second app: the lead pastes the link and opens the shared collection with one click', async () => {
    const leadData3 = path.join(tmp, 'lead-user-data-3');
    const docs = path.join(tmp, 'lead-documents');
    await mkdir(leadData3, { recursive: true });
    await mkdir(docs, { recursive: true });
    const me = (await lead.me()).user;
    await writeFile(path.join(leadData3, 'account.json'), JSON.stringify({ server: base, user: me, token: lead.token, encrypted: false }));
    const app3 = await electron.launch({ args: [appDir], cwd: appDir, env: { ...process.env, APITEST_USER_DATA: leadData3, ELECTRON_RENDERER_URL: '' } });
    try {
      // Downloads go to Documents/apitest/<workspace>/: keep them in the temp folder.
      await app3.evaluate(({ app }, d) => app.setPath('documents', d), docs);
      const page3 = await app3.firstWindow();
      page3.on('pageerror', (err) => console.error('\n[lead app 3 error]', err));
      const ui3 = (sel, opts) => page3.locator(sel, opts);
      // The welcome screen lists what is shared with him.
      await ui3('.shared-panel.shared-in-welcome .shared-ws-name', { hasText: 'QA team' }).waitFor();
      await ui3('.shared-panel button.link-btn', { hasText: 'Paste an invitation link' }).click();
      await ui3('input[aria-label="Invitation link to join"]').fill(leadLink);
      await ui3('.shared-join button', { hasText: 'Join' }).click();
      await ui3('.shared-panel .shared-ws-name', { hasText: 'Checkout team' }).waitFor();
      await ui3('button[aria-label="Open shared Scratch requests"]').waitFor();
      await ui3('button[aria-label="Open shared Demo API"]').click();
      await ui3('.collection-name', { hasText: 'Demo API' }).waitFor();
      await ui3('.share-btn.shared').waitFor();
      const root = path.join(docs, 'apitest', 'checkout-team', 'demo-api');
      assert.ok(existsSync(path.join(root, 'collection.yaml')), 'downloaded into Documents/apitest/<workspace>/');
      // It is remembered: the list knows the folder, so the next click opens it instead of downloading again.
      const again = await page3.evaluate(
        (wid) => window.api.listShared().then((l) => l.find((w) => w.id === wid).collections.find((c) => c.name === 'Demo API').localRoot),
        checkoutId,
      );
      assert.equal(again, root);
      await ui3('.shared-panel .shared-col.selected', { hasText: 'Demo API' }).waitFor();
    } finally {
      await Promise.race([app3.close().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
    }
  });


  // ---------- M12: stop sharing ----------
  await check('Stop sharing: the folder becomes a plain collection again, with the same ids', async () => {
    // Ada opens the Demo API copy she shared in step 25 from the Shared list (it is remembered there).
    await ui('.shared-panel button[aria-label="Open shared Demo API"]').first().click();
    await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
    await ui('.share-btn.shared').waitFor();
    const before = (await lead.getItems(checkoutId, JSON.parse(await readFile(path.join(shareCopy, '.apitest', 'sync.json'), 'utf8')).collectionId)).items
      .filter((i) => i.kind === 'request')
      .map((i) => i.id)
      .sort();
    await ui('.share-btn').click();
    await shareDialog().locator('button.link-btn', { hasText: 'Stop sharing…' }).click();
    // Keep it in the workspace for the others; only this folder stops syncing.
    await shareDialog().locator('[aria-label="Stop sharing"] button.danger', { hasText: 'Stop sharing' }).click();
    await shareDialog().locator('text=Put this collection in a team workspace').waitFor();
    await shareDialog().locator('.modal-footer button', { hasText: 'Done' }).click();
    assert.equal(existsSync(path.join(shareCopy, '.apitest', 'sync.json')), false);
    await ui('.share-btn:not(.shared)').waitFor();
    // Still in the workspace for everyone else, and no longer marked as open here.
    const remote = (await page.evaluate(() => window.api.listShared())).flatMap((w) => w.collections).find((c) => c.name === 'Demo API' && c.localRoot === undefined);
    assert.ok(remote, 'the shared copy stays in the workspace');
    // The same request ids in the folder as on the server.
    const local = await page.evaluate((r) => window.api.loadCollection(r), shareCopy);
    const ids = [];
    const walk = (items) => items.forEach((i) => (i.kind === 'folder' ? walk(i.items) : ids.push(i.request.id)));
    walk(local.items);
    assert.deepEqual(ids.sort(), before);
  });

  console.log('\nSync smoke test passed.');
} catch (err) {
  console.error('\nFAILED:', err);
  if (shots) await page.screenshot({ path: path.join(shots, 'sync-failure.png') }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  await app.close().catch(() => undefined);
  await server.close();
  await db.close();
  await idp.close();
  await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
}
