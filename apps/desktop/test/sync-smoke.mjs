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
import { buildApp } from '../../server/dist/app.js';
import { migrate, openPglite } from '../../server/dist/db.js';
import { SyncClient } from '../../../packages/core/dist/index.js';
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
    assert.deepEqual(
      members.map((m) => [m.email, m.role]),
      [
        ['lead@example.com', 'owner'],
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

  await check('Ada signs in with Google and joins the team with her invitation link', async () => {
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

    await openWorkspaces();
    await wsDialog().locator('text=No workspaces yet').waitFor();
    await ui('button.link-btn', { hasText: 'Join with an invitation' }).click();
    await ui('input[aria-label="Invitation link"]').fill(adaInvite.url);
    await ui('.ws-inline-form button', { hasText: 'Join' }).click();
    await ui('.ws-item.active', { hasText: 'QA team' }).waitFor();
    await ui('.ws-title .role-chip', { hasText: 'Editor' }).waitFor();
    await closeWorkspaces();
  });

  await check('upload the open collection to the workspace', async () => {
    await pickFolder(demo);
    await ui('.welcome-card', { hasText: 'Open or create' }).click();
    await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
    await ui('button.workspaces-btn', { hasText: 'Workspaces' }).waitFor();
    await openWorkspaces();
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

  await check('someone else uploaded since: the upload warns, then replaces on request', async () => {
    const [remote] = await lead.listCollections(ws.id);
    const { items } = await lead.getItems(ws.id, remote.id);
    const login = items.find((i) => i.kind === 'request' && i.name === 'Login');
    login.data.name = login.name = 'Login (lead)';
    await lead.putItems(
      ws.id,
      remote.id,
      items.map(({ version, updatedAt, updatedBy, ...it }) => it),
    );

    await openWorkspaces();
    await ui('.ws-upload button.primary', { hasText: 'Upload changes' }).click();
    await ui('.ws-conflict', { hasText: 'Lead uploaded a newer version' }).waitFor();
    await ui('.ws-conflict button', { hasText: 'Upload anyway' }).click();
    // The warning closes only once the forced upload succeeded (an earlier toast may still be showing).
    await ui('.ws-conflict').waitFor({ state: 'detached' });
    const after = await lead.getItems(ws.id, remote.id);
    assert.ok(after.items.some((i) => i.kind === 'request' && i.name === 'Login'), 'the upload replaced the lead version');
    await closeWorkspaces();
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
    await ui('input[aria-label="Email to invite"]').fill('grace@example.com');
    await ui('select[aria-label="Role for the invitation"]').selectOption('viewer');
    await ui('.ws-invite button', { hasText: 'Invite' }).click();
    const url = await ui('input[aria-label="Invitation link to send"]').inputValue();
    assert.ok(url.startsWith(`${base}/invite/`));
    await ui('.ws-invitations li', { hasText: 'grace@example.com' }).waitFor();
    if (shots) await page.screenshot({ path: path.join(shots, 'sync-workspaces-dialog.png') });
    await ui('.ws-invitations li button', { hasText: 'Withdraw' }).click();
    await ui('.ws-invitations li').waitFor({ state: 'detached' });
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

  // ---------- step 4: live notice and reload ----------
  /** The lead changes the shared collection: `fn` edits the items, then they are uploaded. */
  const leadUploads = async (fn) => {
    const [remote] = await lead.listCollections(ws.id);
    const { items } = await lead.getItems(ws.id, remote.id);
    const next = fn(items.map(({ version, updatedAt, updatedBy, ...it }) => it));
    await lead.putItems(ws.id, remote.id, next);
    return (await lead.listCollections(ws.id))[0];
  };
  const rename = (items, from, to) => {
    const it = items.find((i) => i.kind === 'request' && i.name === from);
    it.name = it.data.name = to;
    return items;
  };
  const banner = () => ui('.sync-banner');

  await check('a teammate’s upload shows a notice; Reload brings it in and keeps local secrets', async () => {
    const localFile = path.join(demo, '.apitest', 'local.yaml');
    await mkdir(path.dirname(localFile), { recursive: true });
    const env = (await lead.getItems(ws.id, (await lead.listCollections(ws.id))[0].id)).items.find((i) => i.kind === 'environment');
    const localYaml = `environments:\n  ${env.id}:\n    password: s3cret-local\n`;
    await writeFile(localFile, localYaml, 'utf8');

    // No notice before: Ada's own forced upload (step 13) made the lead's earlier change stale.
    assert.equal(await banner().count(), 0, 'no stale notice');
    const remote = await leadUploads((items) => rename(items, 'Login', 'Login v2').filter((i) => i.name !== 'Delete user'));
    await banner().locator('text=Lead').waitFor({ timeout: 10_000 });
    assert.match(await banner().textContent(), /uploaded changes to “Demo API” in QA team/);
    await ui('button.workspaces-btn .update-dot').waitFor();
    await banner().locator('button', { hasText: 'Reload' }).click();
    await ui('.toast', { hasText: 'Reloaded from QA team' }).waitFor();
    await banner().waitFor({ state: 'detached' });
    await ui('.tree-row.request', { hasText: 'Login v2' }).waitFor();
    await ui('.tree-row.request', { hasText: 'Delete user' }).waitFor({ state: 'detached' });
    assert.equal(existsSync(path.join(demo, 'users', '04-delete-user.yaml')), false);
    assert.equal(await readFile(localFile, 'utf8'), localYaml, 'local values untouched');
    const link = JSON.parse(await readFile(path.join(demo, '.apitest', 'sync.json'), 'utf8'));
    assert.equal(link.version, remote.version);
    assert.equal(await ui('button.workspaces-btn .update-dot').count(), 0);
  });

  await check('files changed here since the last sync are named before Reload replaces them', async () => {
    const file = path.join(demo, '01-login.yaml');
    await writeFile(file, (await readFile(file, 'utf8')).replace('name: Login v2', 'name: Login (Ada)'), 'utf8');
    await ui('.tree-row.request', { hasText: 'Login (Ada)' }).waitFor();

    await leadUploads((items) => rename(items, 'Get user', 'Get user v2'));
    await banner().locator('text=Lead').waitFor({ timeout: 10_000 });
    await banner().locator('button', { hasText: 'Reload' }).click();
    await banner().locator('text=You changed 1 file here since the last sync').waitFor();
    assert.match(await banner().locator('.sync-files').textContent(), /01-login\.yaml/);
    assert.match(await readFile(file, 'utf8'), /name: Login \(Ada\)/, 'nothing replaced yet');
    await banner().locator('button', { hasText: 'Reload anyway' }).click();
    await banner().waitFor({ state: 'detached' });
    await ui('.tree-row.request', { hasText: 'Get user v2' }).waitFor();
    await ui('.tree-row.request', { hasText: 'Login v2' }).waitFor();
  });

  await check('your own upload gives no notice', async () => {
    const ada = (await lead.getWorkspace(ws.id)).members.find((m) => m.email === 'ada@example.com');
    await lead.setMemberRole(ws.id, ada.userId, 'editor');
    const res = await page.evaluate(([root, wid]) => window.api.uploadToWorkspace(root, wid), [demo, ws.id]);
    assert.equal(res.ok, true);
    await page.waitForTimeout(1500);
    assert.equal(await banner().count(), 0);
  });

  await check('a deleted collection is announced; the files stay', async () => {
    const [remote] = await lead.listCollections(ws.id);
    await lead.deleteCollection(ws.id, remote.id);
    await banner().locator('text=Lead deleted this collection from QA team').waitFor({ timeout: 10_000 });
    await banner().locator('button', { hasText: 'OK' }).click();
    assert.ok(existsSync(path.join(demo, 'collection.yaml')));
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
