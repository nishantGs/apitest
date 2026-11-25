// Screenshots for docs/COLLABORATION.md, taken from the real app: two app
// windows (Ada, the team lead, and Sam, a teammate) on one sync server.
//
//   npm run build                                   (core + server)
//   npm run docs:collab-screenshots -w @apitest/desktop
//
// Writes docs/images/collab/*.png. Everything is a throwaway: copies of the
// demo collection, the demo API, an in-memory sync server, a stand-in
// "Google" sign-in and a mailer that keeps the invitation email instead of
// sending it. Run it again after UI changes.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { buildApp } from '../../server/dist/app.js';
import { migrate, openPglite } from '../../server/dist/db.js';
import { SyncClient } from '../../../packages/core/dist/index.js';
import { startFakeOidc } from '../../server/test/fake-oidc.mjs';

const here = import.meta.dirname;
const repo = path.resolve(here, '../../..');
const appDir = path.resolve(here, '..');
const out = path.join(repo, 'docs', 'images', 'collab');
await mkdir(out, { recursive: true });

const tmp = await mkdtemp(path.join(tmpdir(), 'apitest-collab-'));
const projects = path.join(tmp, 'projects');
const root = path.join(projects, 'demo-api');
await cp(path.join(repo, 'examples/demo-collection'), root, { recursive: true });

// ----- the demo API, a sync server with a mailer that keeps what it sends, a stand-in Google -----
const demo = createDemoServer();
await new Promise((r) => demo.listen(0, '127.0.0.1', r));
const demoUrl = `http://127.0.0.1:${demo.address().port}`;
const envFile = path.join(root, 'environments', 'local.yaml');
await writeFile(envFile, (await readFile(envFile, 'utf8')).replace('http://localhost:4010', demoUrl));

const idp = await startFakeOidc();
const db = await openPglite();
await migrate(db);
const mails = [];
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
const server = await buildApp({ db, config, mailer: { send: async (m) => void mails.push(m) } });
await server.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${server.server.address().port}`;
config.publicUrl = base;

// Ada set the server up: she has the first account.
await new SyncClient(base).register({ email: 'ada@example.com', password: 'ada password', name: 'Ada Lovelace' });

// ----- two app windows; both were installed with the company's server built in (APITEST_SERVER) -----
const launch = async (name) => {
  const userData = path.join(tmp, `${name}-user-data`);
  const docs = path.join(tmp, `${name}-documents`);
  await mkdir(userData, { recursive: true });
  await mkdir(docs, { recursive: true });
  const app = await electron.launch({ args: [appDir], cwd: appDir, env: { ...process.env, APITEST_USER_DATA: userData, APITEST_SERVER: base, ELECTRON_RENDERER_URL: '' } });
  await app.evaluate(({ app: a, shell }, d) => {
    a.setPath('documents', d); // "Shared" downloads go to <documents>/apitest/
    globalThis.__opened = [];
    shell.openExternal = async (url) => void globalThis.__opened.push(url); // the browser is played by this script
  }, docs);
  const page = await app.firstWindow();
  page.on('pageerror', (err) => console.error(`\n[${name} app error]`, err));
  await page.evaluate(() => localStorage.setItem('theme', 'light'));
  await page.reload();
  return { app, page, ui: (sel, opts) => page.locator(sel, opts) };
};

const shot = async (who, name) => {
  await who.page.waitForTimeout(400); // let transitions and toasts settle
  await who.page.screenshot({ path: path.join(out, `${name}.png`) });
  console.log(`  docs/images/collab/${name}.png`);
};
const closeModal = (who) => who.ui('.modal-header button[title=Close]').first().click();
const pick = (who, paths) =>
  who.app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: f });
  }, paths);

/** Plays the browser for "Sign in with Google": follows the opened URL to the server's /signed-in page. */
async function browse(who) {
  let opened = [];
  for (let i = 0; i < 100 && !opened.length; i++) {
    opened = await who.app.evaluate(() => globalThis.__opened);
    if (!opened.length) await who.page.waitForTimeout(100);
  }
  let url = opened[0];
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetch(url, { redirect: 'manual' });
    url = new URL(res.headers.get('location'), url).toString();
    if (url.startsWith(`${base}/signed-in`)) return;
  }
  throw new Error('sign-in did not finish');
}

const adaApp = await launch('ada');
let samApp;
const A = adaApp.ui;

try {
  // 1. Ada signs in: the server is built in, so there is no address to type.
  await A('button[aria-label=Account]').click();
  await A('.account-server-line', { hasText: 'Your team’s server' }).waitFor();
  await A('input[aria-label=Email]').fill('ada@example.com');
  await A('input[aria-label=Password]').fill('ada password');
  await shot(adaApp, '01-sign-in');
  await A('.account-form button.primary', { hasText: 'Sign in' }).click();
  await A('.account-user .account-name', { hasText: 'Ada Lovelace' }).waitFor();
  await closeModal(adaApp);

  // 2. She opens her collection and clicks Share: a new team workspace.
  await pick(adaApp, [root]);
  await A('.welcome-card', { hasText: 'Open or create' }).click();
  await A('.collection-name', { hasText: 'Demo API' }).waitFor();
  await A('.env-select').selectOption({ label: 'local' });
  const hide = A('.getting-started button[aria-label="Hide getting started"]');
  if (await hide.count()) await hide.click();
  await A('.tree-row.request', { hasText: 'Login' }).click();
  await A('.share-btn').click();
  await A('select[aria-label="Team workspace"]').selectOption('__new__');
  await A('input[aria-label="New workspace name"]').fill('QA team');
  await shot(adaApp, '02-share');
  await A('[role=dialog] button.primary', { hasText: 'Share' }).click();
  await A('.share-where', { hasText: 'Shared in QA team' }).waitFor();

  // 3. She invites Sam by email.
  await A('input[aria-label="Email to invite"]').fill('sam@example.com');
  await A('.ws-invite button', { hasText: 'Invite' }).click();
  await A('[aria-label="Invitation result"]', { hasText: 'Invitation emailed to' }).waitFor();
  await shot(adaApp, '03-invite');
  await A('.modal-footer button', { hasText: 'Done' }).click();

  // 4. The invitation email Sam gets (rendered as his mail program would show it).
  const mail = mails.find((m) => m.to === 'sam@example.com');
  const [mailWin] = await Promise.all([
    adaApp.app.waitForEvent('window'),
    adaApp.app.evaluate(({ BrowserWindow }, html) => {
      const w = new BrowserWindow({ width: 720, height: 560, title: 'Invitation email' });
      void w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    }, mail.html),
  ]);
  await mailWin.waitForLoadState();
  await mailWin.waitForTimeout(300);
  await mailWin.screenshot({ path: path.join(out, '04-invitation-email.png') });
  console.log('  docs/images/collab/04-invitation-email.png');
  await mailWin.close();

  // 5. Sam opens the app and signs in with Google (as sam@example.com): the workspace is simply there.
  samApp = await launch('sam');
  const S = samApp.ui;
  await S('.shared-panel', { hasText: 'Sign in' }).waitFor();
  await S('button[aria-label=Account]').click();
  idp.user = { sub: 'g-sam', email: 'sam@example.com', email_verified: true, name: 'Sam Rivera' };
  await S('button.provider-btn', { hasText: 'Sign in with Google' }).click();
  await browse(samApp);
  await S('.account-user .account-name', { hasText: 'Sam Rivera' }).waitFor();
  await closeModal(samApp);
  await S('.shared-panel .shared-ws-name', { hasText: 'QA team' }).waitFor();
  await S('button[aria-label="Open shared Demo API"]').waitFor();
  await shot(samApp, '05-teammate-welcome');

  // 6. One click opens it.
  await S('button[aria-label="Open shared Demo API"]').click();
  await S('.collection-name', { hasText: 'Demo API' }).waitFor();
  await S('.share-btn.shared').waitFor();
  const samHide = S('.getting-started button[aria-label="Hide getting started"]');
  if (await samHide.count()) await samHide.click();
  await S('.tree-row.request', { hasText: 'List users' }).click();
  // The "Opened … (saved in <folder>)" toast shows a path of this machine: not in the docs.
  await S('.toast').waitFor({ state: 'detached', timeout: 15_000 });
  await shot(samApp, '06-teammate-opened');

  // 7. Sam saves a change; it arrives in Ada's window by itself.
  await S('input[aria-label="Request name"]').fill('List users (paged)');
  await samApp.page.keyboard.press('Control+s');
  await A('.toast', { hasText: "Sam Rivera's changes arrived" }).waitFor({ timeout: 15_000 });
  await A('.tree-row.request', { hasText: 'List users (paged)' }).click();
  await shot(adaApp, '07-change-arrives');

  // 8. Sam is editing "Get user": it is locked for Ada, with his name.
  await S('.tree-row.request', { hasText: 'Get user' }).click();
  await S('input[aria-label="Request name"]').fill('Get user by id');
  const row = A('.tree-row.request', { hasText: 'Get user' });
  await row.locator('.lock-tag', { hasText: 'Sam Rivera' }).waitFor({ timeout: 15_000 });
  await row.click();
  await A('.lock-notice').waitFor();
  await shot(adaApp, '08-edit-lock');
  await samApp.page.keyboard.press('Control+s');
  // His save arrives, then the lock goes (a moment after the save).
  await A('.tree-row.request', { hasText: 'Get user by id' }).waitFor({ timeout: 15_000 });
  await A('.tree-row .lock-tag').waitFor({ state: 'detached', timeout: 15_000 });

  // 9. Presence: both have "Login" open.
  await S('.tree-row.request', { hasText: 'Login' }).click();
  await A('.tree-row.request', { hasText: 'Login' }).click();
  await A('.also-here', { hasText: 'Sam Rivera' }).waitFor({ timeout: 15_000 });
  await shot(adaApp, '09-presence');

  // 10. Team runs: Ada runs the collection; Sam sees the result in his runner.
  await A('.view-switch button', { hasText: 'Runner' }).click();
  await A('.runner button.primary', { hasText: 'Run' }).click();
  await A('.runner p.muted', { hasText: 'Results shared with QA team' }).waitFor({ timeout: 30_000 });
  await S('.view-switch button', { hasText: 'Runner' }).click();
  const run = S('.team-runs li', { hasText: 'Ada Lovelace' }).first();
  await run.waitFor({ timeout: 15_000 });
  await run.locator('.run-row').click();
  await run.locator('.run-detail').waitFor();
  await shot(samApp, '10-team-runs');
  await A('.view-switch button', { hasText: 'Request' }).click();
  await S('.view-switch button', { hasText: 'Request' }).click();

  // 11. Members and roles (Workspaces, top right).
  await A('button.workspaces-btn').click();
  await A('.ws-item.active', { hasText: 'QA team' }).waitFor();
  await A('.ws-members li', { hasText: 'sam@example.com' }).waitFor();
  await shot(adaApp, '11-members');
  await closeModal(adaApp);

  // 12. Stop sharing (this folder only, or deleted from the workspace too).
  await A('.share-btn').click();
  await A('[role=dialog] button.link-btn', { hasText: 'Stop sharing…' }).click();
  await A('[aria-label="Stop sharing"]').waitFor();
  await shot(adaApp, '12-stop-sharing');
  await A('[aria-label="Stop sharing"] button', { hasText: 'Cancel' }).click();
  await A('.modal-footer button', { hasText: 'Done' }).click();

  // 13. With git instead: a collection kept in a repository, two changes, and the commit check.
  const gitRoot = path.join(projects, 'payments-api');
  await cp(path.join(repo, 'examples/demo-collection'), gitRoot, { recursive: true });
  await writeFile(path.join(gitRoot, 'collection.yaml'), (await readFile(path.join(gitRoot, 'collection.yaml'), 'utf8')).replace('name: Demo API', 'name: Payments API'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: gitRoot, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Payments API tests');
  await pick(adaApp, [gitRoot]);
  await A('.topbar button', { hasText: 'Open…' }).click();
  await A('.collection-name', { hasText: 'Payments API' }).waitFor();
  await A('.tree-row.request', { hasText: 'Delete user' }).click();
  await A('input[aria-label="Request name"]').fill('Delete user by id');
  await adaApp.page.keyboard.press('Control+s');
  await writeFile(path.join(gitRoot, 'users', '05-update-user.yaml'), 'name: Update user\nmethod: PATCH\nurl: "{{baseUrl}}/users/1"\n');
  await A('.git-line .git-changed', { hasText: '2 changed' }).waitFor({ timeout: 15_000 });
  await A('.git-line').click();
  await A('[role=dialog][aria-label="Git"] button', { hasText: 'Check before commit' }).click();
  await A('[role=dialog][aria-label="Git"] .git-problems, [role=dialog][aria-label="Git"] .pass-text').first().waitFor();
  await shot(adaApp, '13-git');
  await closeModal(adaApp);

  // 14. A merge conflict after a pull, reported instead of half read.
  const conflictFile = path.join(gitRoot, 'users', '02-get-user.yaml');
  const good = await readFile(conflictFile, 'utf8');
  await writeFile(conflictFile, `<<<<<<< HEAD\n${good}=======\n${good.replace('name: Get user', 'name: Get one user')}>>>>>>> origin/main\n`);
  await A('[role=alert][aria-label="Merge conflict"]').waitFor({ timeout: 15_000 });
  await shot(adaApp, '14-merge-conflict');
  await writeFile(conflictFile, good);

  console.log('Done.');
} catch (err) {
  console.error('FAILED:', err);
  for (const [who, name] of [
    [adaApp, 'ada'],
    [samApp, 'sam'],
  ]) {
    if (who) await who.page.screenshot({ path: path.join(tmp, `failure-${name}.png`) }).catch(() => undefined);
  }
  console.error(`(last screens: ${tmp}\\failure-*.png)`);
  process.exitCode = 1;
} finally {
  for (const who of [adaApp, samApp]) {
    if (!who) continue;
    const proc = who.app.process();
    await Promise.race([who.app.close().catch(() => undefined), new Promise((r) => setTimeout(r, 4000))]);
    try {
      proc.kill();
    } catch {}
  }
  await server.close();
  await db.close();
  await idp.close();
  await new Promise((r) => demo.close(r));
  if (!process.exitCode) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
}
