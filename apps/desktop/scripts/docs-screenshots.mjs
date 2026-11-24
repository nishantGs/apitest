// Screenshots for README.md and docs/USAGE.md, taken from the real app.
//
//   npm run build                         (core + server: the sync server is started in-process)
//   npm run docs:screenshots -w @apitest/desktop
//
// Writes docs/images/*.png. Uses throwaway copies of the demo collection,
// the demo API, an in-memory sync server and a stand-in Google sign-in, so
// nothing on this machine is touched. Run it again after UI changes.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import WebSocket from 'ws';
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { buildApp } from '../../server/dist/app.js';
import { migrate, openPglite } from '../../server/dist/db.js';
import { SyncClient } from '../../../packages/core/dist/index.js';
import { startFakeOidc } from '../../server/test/fake-oidc.mjs';

const here = import.meta.dirname;
const repo = path.resolve(here, '../../..');
const appDir = path.resolve(here, '..');
const out = path.join(repo, 'docs', 'images');
await mkdir(out, { recursive: true });

const tmp = await mkdtemp(path.join(tmpdir(), 'apitest-docs-'));
const userData = path.join(tmp, 'user-data');
await mkdir(userData, { recursive: true });
const parent = path.join(tmp, 'projects');
const root = path.join(parent, 'demo-api');
await cp(path.join(repo, 'examples/demo-collection'), root, { recursive: true });

// ----- the demo API and a sync server -----
const demo = createDemoServer();
await new Promise((r) => demo.listen(0, '127.0.0.1', r));
const envFile = path.join(root, 'environments', 'local.yaml');
await writeFile(envFile, (await readFile(envFile, 'utf8')).replace('http://localhost:4010', `http://127.0.0.1:${demo.address().port}`));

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

// Ada (this app) owns the team's workspace; Sam is a teammate working in another app.
const ada = new SyncClient(base);
await ada.register({ email: 'ada@example.com', password: 'ada password', name: 'Ada Lovelace' });
const ws = await ada.createWorkspace('QA team');
const samInvite = await ada.invite(ws.id, 'sam@example.com', 'editor');
const sam = new SyncClient(base);
await sam.register({ email: 'sam@example.com', password: 'sam password', name: 'Sam Rivera', inviteToken: samInvite.added ? '' : samInvite.token });

// ----- the app -----
const app = await electron.launch({ args: [appDir], cwd: appDir, env: { ...process.env, APITEST_USER_DATA: userData, ELECTRON_RENDERER_URL: '' } });
const page = await app.firstWindow();
const ui = (sel, opts) => page.locator(sel, opts);
const pick = (paths) =>
  app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: f });
  }, paths);
const theme = async (t) => {
  await page.evaluate((v) => localStorage.setItem('theme', v), t);
  await page.reload();
};
const shot = async (name) => {
  await page.waitForTimeout(400); // let transitions and toasts settle
  await page.screenshot({ path: path.join(out, `${name}.png`) });
  console.log(`  docs/images/${name}.png`);
};
const closeModal = () => ui('.modal-header button[title=Close]').click();

try {
  await theme('light');

  // 1. Welcome
  await ui('.welcome-card', { hasText: 'Try the sample collection' }).waitFor();
  await shot('welcome');

  // 2. Open the demo collection, pick an environment, send a request
  await pick([root]);
  await ui('.welcome-card', { hasText: 'Open or create' }).click();
  await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
  await ui('.env-select').selectOption({ label: 'local' });
  const hide = ui('.getting-started button[aria-label="Hide getting started"]');
  await ui('.tree-row.request', { hasText: 'Login' }).click();
  await ui('button.primary', { hasText: 'Send' }).click();
  await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
  await shot('request-response');

  // 3. Assertions and their results
  await ui('.tree-row.request', { hasText: 'Create user' }).click();
  await page.keyboard.press('Control+Enter');
  await ui('.response-meta .status-pill', { hasText: '201' }).waitFor();
  await ui('.request-editor .tabs button', { hasText: 'Assertions' }).click();
  await ui('.response .tabs button', { hasText: 'Tests' }).click();
  await shot('assertions');

  // 4. Variables window
  await ui('.topbar button[title^="Variables"]').click();
  await ui('.modal').waitFor();
  await ui('.modal button', { hasText: 'local' }).first().click().catch(() => undefined);
  await shot('variables');
  await closeModal();

  // 5. Code snippets
  await ui('.tree-row.request', { hasText: 'Login' }).click();
  await ui('.code-btn').click();
  await ui('.modal button[role="tab"]', { hasText: 'Python (requests)' }).click();
  await shot('snippets');
  await closeModal();

  // 6. Runner
  await ui('.view-switch button', { hasText: 'Runner' }).click();
  await ui('.runner button.primary', { hasText: 'Run' }).click();
  await ui('.run-summary').waitFor({ timeout: 15000 });
  await shot('runner');

  // 7. History
  await ui('.view-switch button', { hasText: 'History' }).click();
  await page.waitForTimeout(300);
  await shot('history');
  await ui('.view-switch button', { hasText: 'Request' }).click();
  if (await hide.count()) await hide.click();

  // 8. Import preview (a Postman collection)
  await pick([path.join(repo, 'examples/import/demo-api.postman_collection.json')]);
  await ui('button', { hasText: 'Import / Export ▾' }).click();
  await ui('.dropdown button', { hasText: 'Postman, OpenAPI or Swagger file' }).click();
  await ui('.import-summary').waitFor();
  await shot('import');
  await closeModal();

  // 8b. Git (M9): the collection kept in a repository; one request changed, one new, then the commit check
  const gitCli = (...args) =>
    execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'ignore' });
  gitCli('init', '-q', '-b', 'main');
  gitCli('add', '-A');
  gitCli('commit', '-q', '-m', 'API tests');
  await ui('.tree-row.request', { hasText: 'Delete user' }).click();
  await ui('input[aria-label="Request name"]').fill('Delete user by id');
  await page.keyboard.press('Control+s');
  await writeFile(path.join(root, 'users', '05-update-user.yaml'), 'name: Update user\nmethod: PATCH\nurl: "{{baseUrl}}/users/1"\n');
  await ui('.tree-row.request', { hasText: 'Update user' }).waitFor();
  await ui('.git-line .git-changed', { hasText: '2 changed' }).waitFor({ timeout: 10_000 });
  await ui('.git-line').click();
  await ui('[role=dialog][aria-label="Git"] button', { hasText: 'Check before commit' }).click();
  await ui('[role=dialog][aria-label="Git"] .git-problems, [role=dialog][aria-label="Git"] .pass-text').first().waitFor();
  await shot('git');
  await closeModal();
  gitCli('add', '-A');
  gitCli('commit', '-q', '-m', 'Delete user by id, Update user');

  // 9. Account: the team's server, Google or email and password
  await ui('button[aria-label=Account]').click();
  await ui('input[aria-label="Server address"]').fill(base);
  await ui('button', { hasText: 'Connect' }).click();
  await ui('button.provider-btn', { hasText: 'Sign in with Google' }).waitFor();
  await shot('account-sign-in');
  await ui('input[aria-label=Email]').fill('ada@example.com');
  await ui('input[aria-label=Password]').fill('ada password');
  await ui('.account-form button.primary', { hasText: 'Sign in' }).click();
  await ui('.account-user .account-name', { hasText: 'Ada Lovelace' }).waitFor();
  await ui('.modal-footer button', { hasText: 'Close' }).click();

  // 10. Share (M11c): put the collection in the team workspace, invite someone by email
  await ui('.share-btn').click();
  await ui('select[aria-label="Team workspace"]').selectOption({ label: 'QA team' });
  await shot('share-choose');
  await ui('[role=dialog] button.primary', { hasText: 'Share' }).click();
  await ui('.share-where', { hasText: 'Shared in QA team' }).waitFor();
  await ui('input[aria-label="Email to invite"]').fill('grace@example.com');
  await ui('.ws-invite button', { hasText: 'Invite' }).click();
  await ui('input[aria-label="Invitation link to send"]').waitFor();
  await shot('share');
  await closeModal();
  // The Shared list in the sidebar, and the Workspaces dialog for members and roles.
  await ui('.shared-panel .shared-col.selected', { hasText: 'Demo API' }).waitFor();
  await ui('button.workspaces-btn').click();
  await ui('.ws-item.active', { hasText: 'QA team' }).waitFor();
  await ui('.ws-collections li', { hasText: 'Demo API' }).waitFor();
  await shot('workspaces');
  await closeModal();

  // 11. A teammate's change arrives by itself
  const [col] = await sam.listCollections(ws.id);
  const items = (await sam.getItems(ws.id, col.id)).items;
  const strip = ({ version, updatedAt, updatedBy, ...it }) => it;
  const list = strip(items.find((i) => i.kind === 'request' && i.name === 'List users'));
  list.name = list.data.name = 'List users (paged)';
  await sam.putItem(ws.id, col.id, list);
  await ui('.toast', { hasText: "Sam Rivera's changes arrived" }).waitFor({ timeout: 10_000 });
  await ui('.tree-row.request', { hasText: 'List users (paged)' }).click();
  await shot('live-update');

  // 12. A request Sam is editing: locked, read-only, with his name
  const getUser = items.find((i) => i.kind === 'request' && i.name === 'Get user');
  const sock = new WebSocket(`${base.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${sam.token}` } });
  await new Promise((r) => sock.on('open', r));
  sock.send(JSON.stringify({ type: 'lock', workspaceId: ws.id, collectionId: col.id, itemId: getUser.id }));
  const row = ui('.tree-row.request', { hasText: 'Get user' });
  await row.locator('.lock-tag').waitFor({ timeout: 10_000 });
  await row.click();
  await ui('.lock-notice').waitFor();
  await shot('edit-lock');
  sock.close();

  // 12b. Presence (M12): Sam has "Login" open in his app
  const login = items.find((i) => i.kind === 'request' && i.name === 'Login');
  const samView = new WebSocket(`${base.replace('http', 'ws')}/api/ws`, { headers: { authorization: `Bearer ${sam.token}` } });
  await new Promise((r) => samView.on('open', r));
  samView.send(JSON.stringify({ type: 'subscribe', workspaceId: ws.id }));
  samView.send(JSON.stringify({ type: 'view', workspaceId: ws.id, collectionId: col.id, itemId: login.id }));
  await ui('.tree-row.request', { hasText: 'Login' }).locator('.faces').waitFor({ timeout: 10_000 });
  await ui('.tree-row.request', { hasText: 'Login' }).click();
  await ui('.also-here', { hasText: 'Sam Rivera' }).waitFor({ timeout: 10_000 });
  await shot('presence');

  // 12c. Team runs (M12): Ada runs the collection here; Sam shared a failing run earlier
  await ui('.view-switch button', { hasText: 'Runner' }).click();
  await ui('.runner button.primary', { hasText: 'Run' }).click();
  await ui('.runner p.muted', { hasText: 'Results shared with QA team' }).waitFor({ timeout: 30_000 });
  const [adaRun] = await ada.listRuns(ws.id, col.id);
  const full = (await ada.getRun(ws.id, col.id, adaRun.id)).run;
  const failing = structuredClone(full);
  failing.passed = false;
  failing.environment = 'staging';
  failing.startedAt = new Date(Date.now() - 3600_000).toISOString();
  failing.totals = { ...failing.totals, failedRequests: 1, failedAssertions: 1 };
  const bad = failing.results.find((r) => r.name.startsWith('List users'));
  Object.assign(bad, { passed: false, status: 500, failures: ['status: expected 200, got 500'] });
  await sam.addRun(ws.id, col.id, failing);
  await ui('.team-runs li', { hasText: 'Sam Rivera' }).first().locator('.run-row').click();
  await ui('.team-run-failure').first().waitFor({ timeout: 10_000 });
  await shot('team-runs');
  await ui('.view-switch button', { hasText: 'Request' }).click();
  samView.close();

  // 13. The same request screen in the dark theme (README header)
  await theme('dark');
  await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
  await ui('.tree-row.request', { hasText: 'Login' }).click();
  await ui('button.primary', { hasText: 'Send' }).click();
  await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
  await shot('hero-dark');
  await page.evaluate(() => localStorage.removeItem('theme'));
  console.log('Done.');
} catch (err) {
  console.error('FAILED:', err);
  await page.screenshot({ path: path.join(tmp, 'failure.png') }).catch(() => undefined);
  console.error(`(last screen: ${path.join(tmp, 'failure.png')})`);
  process.exitCode = 1;
} finally {
  const proc = app.process();
  await Promise.race([app.close().catch(() => undefined), new Promise((r) => setTimeout(r, 4000))]);
  try {
    proc.kill();
  } catch {}
  await server.close();
  await db.close();
  await idp.close();
  await new Promise((r) => demo.close(r));
  if (!process.exitCode) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
}
