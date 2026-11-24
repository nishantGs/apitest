// End-to-end smoke test: launches the built Electron app against a copy of the
// demo collection and the demo API server, then clicks through the main flows.
//
//   npm run test:smoke -w @apitest/desktop
//
// Set SMOKE_SCREENSHOTS=<dir> to save screenshots along the way.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import { createDemoServer, demoPdf } from '../../../examples/demo-server.mjs';
import YAML from 'yaml';

const here = import.meta.dirname;
const appDir = path.resolve(here, '..');
const shots = process.env.SMOKE_SCREENSHOTS;

const tmp = await mkdtemp(path.join(tmpdir(), 'apitest-smoke-'));
const userData = path.join(tmp, 'user-data');
const root = path.join(tmp, 'collection');
await cp(path.resolve(here, '../../../examples/demo-collection'), root, { recursive: true });

const server = createDemoServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const envFile = path.join(root, 'environments', 'local.yaml');
await writeFile(envFile, (await readFile(envFile, 'utf8')).replace('http://localhost:4010', `http://127.0.0.1:${port}`));

// Open the collection on startup instead of going through the folder dialog.
await mkdir(userData, { recursive: true });
await writeFile(path.join(userData, 'settings.json'), JSON.stringify({ lastCollection: root }));

// APITEST_EXE=<path to apitest.exe> tests an installed app instead of the build in out/ (test/installed.mjs).
const installedExe = process.env.APITEST_EXE;
const app = await electron.launch({
  ...(installedExe ? { executablePath: installedExe, args: [] } : { args: [appDir], cwd: appDir }),
  env: { ...process.env, APITEST_USER_DATA: userData, ELECTRON_RENDERER_URL: '' },
});
if (installedExe) console.log(`Testing the installed app: ${installedExe}`);

let step = 0;
async function check(name, fn) {
  step++;
  process.stdout.write(`${String(step).padStart(2)}. ${name} ... `);
  await fn();
  console.log('ok');
  if (shots) await page.screenshot({ path: path.join(shots, `${String(step).padStart(2, '0')}-${name.replace(/\W+/g, '-')}.png`) });
}

const page = await app.firstWindow();
page.on('pageerror', (err) => console.error('\n[renderer error]', err));
page.on('dialog', (d) => d.accept().catch(() => undefined));
const ui = (sel, opts) => page.locator(sel, opts);
/** Text of the URL bar (a CodeMirror field, not an <input>). */
const urlText = () => page.locator('.url-input .cm-content').textContent();

try {
  await check('opens last collection', async () => {
    await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
    assert.equal(await ui('.tree-row.request').count(), 5);
    assert.equal(await ui('.tree-row.folder .tree-name').first().textContent(), 'Users');
  });

  await check('environment picker lists local', async () => {
    await ui('.env-select').selectOption('local');
  });

  await check('getting started checklist shows where requests open', async () => {
    const gs = ui('.getting-started');
    await gs.waitFor();
    // An environment is selected already; sending, saving and running come later in this test.
    assert.match(await gs.textContent(), /1 of 4 done/);
    assert.equal(await gs.locator('li.done .step-title').textContent(), 'Pick an environment');
  });

  await check('send login, assertions pass, token extracted', async () => {
    await ui('.tree-row.request', { hasText: 'Login' }).click();
    await ui('.url-input').waitFor();
    await ui('button.primary', { hasText: 'Send' }).click();
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    await ui('.pass-text', { hasText: '3 checks passed' }).waitFor();
  });

  await check('create user uses the session token', async () => {
    await ui('.tree-row.request', { hasText: 'Create user' }).click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '201' }).waitFor();
    await ui('.tabs button', { hasText: 'Tests' }).click();
    await ui('.test-list li.pass', { hasText: 'jsonpath $.name equals "Ram"' }).waitFor();
    await ui('h4', { hasText: 'Extracted variables' }).waitFor();
  });

  await check('edit and save with Ctrl+S writes YAML', async () => {
    await ui('.request-editor .tabs button', { hasText: 'Headers' }).click();
    const key = ui('.request-editor table.kv input[placeholder="Header"]').last();
    await key.fill('X-Smoke');
    await ui('.request-editor table.kv .var-input .cm-content').first().fill('yes');
    await ui('.dirty-dot').waitFor();
    await page.keyboard.press('Control+s');
    await ui('.toast', { hasText: 'Saved' }).waitFor();
    await ui('.toast').waitFor({ state: 'detached', timeout: 5000 });
    await ui('.dirty-dot').waitFor({ state: 'detached' });
    const yaml = await readFile(path.join(root, 'users', '01-create-user.yaml'), 'utf8');
    assert.match(yaml, /X-Smoke: yes/);
    assert.match(yaml, /jsonpath: \$\.name\n\s+equals: "\{\{fullName\}\}"/, 'assertions keep the shorthand form');
  });

  await check('file changed on disk reloads the tree', async () => {
    const f = path.join(root, '01-login.yaml');
    await writeFile(f, (await readFile(f, 'utf8')).replace('name: Login', 'name: Sign in'));
    await ui('.tree-row.request', { hasText: 'Sign in' }).waitFor();
  });

  await check('new request via sidebar', async () => {
    await ui('.sidebar-header button[title^="New request"]').click();
    await ui('.modal input').fill('Health check');
    await ui('.modal button.primary').click();
    await page.waitForFunction(() => document.querySelector('.name-input')?.value === 'Health check', null, { timeout: 5000 });
    assert.ok(existsSync(path.join(root, 'health-check.yaml')));
  });

  await check('import from cURL', async () => {
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'cURL command' }).click();
    await ui('.modal textarea').fill(`curl -X POST 'http://127.0.0.1:${port}/echo' -H 'Content-Type: application/json' -d '{"a":1}'`);
    await ui('.modal input[placeholder="Imported request"]').fill('Echo');
    await ui('.modal button.primary', { hasText: 'Import' }).click();
    await ui('.tree-row.request.selected', { hasText: 'Echo' }).waitFor({ timeout: 5000 });
    assert.equal(await ui('.method-select').inputValue(), 'POST');
  });

  await check('runner runs the collection', async () => {
    await ui('.view-switch button', { hasText: 'Runner' }).click();
    await ui('.runner button.primary', { hasText: 'Run' }).click();
    await ui('.run-summary').waitFor({ timeout: 15000 });
    const text = await ui('.run-summary').textContent();
    // The new requests point at endpoints the demo may not have; the demo's own 5 must pass.
    for (const name of ['Sign in', 'Create user', 'Get user', 'List users', 'Delete user']) {
      await ui('.run-list li.pass', { hasText: name }).waitFor();
    }
    assert.match(text, /Requests: \d+\/\d+ passed/);
    // Sending, saving and running ticked off the Getting started steps.
    const settings = JSON.parse(await readFile(path.join(userData, 'settings.json'), 'utf8'));
    assert.deepEqual(settings.onboarding, { environment: true, sent: true, saved: true, ran: true });
  });

  await check('history records sends with secrets masked', async () => {
    await ui('.view-switch button', { hasText: 'History' }).click();
    await ui('.history-list li', { hasText: 'Create user' }).waitFor();
    const raw = await readFile(path.join(userData, 'history.json'), 'utf8');
    const entries = JSON.parse(raw);
    assert.ok(entries.length >= 2);
    assert.ok(!raw.includes('"secret"'), 'the "password" secret value must be masked');
    assert.ok(raw.includes('****'));
  });

  await check('environment editor masks secrets', async () => {
    await ui('button[title^="Variables"]').click();
    const row = ui('.env-vars tr', { has: page.locator('input[value="password"]') });
    assert.equal(await row.locator('.secret-cell input').getAttribute('type'), 'password');
    await ui('.modal button', { hasText: 'Close' }).click();
  });

  await check('saving an environment keeps secrets in local state only', async () => {
    await ui('button[title^="Variables"]').click();
    // A local value for baseUrl, typed into the Local column. The trailing /. makes it
    // distinguishable from the shared value while still resolving to the same server.
    const localBase = `http://127.0.0.1:${port}/.`;
    const baseRow = ui('.env-vars tr', { has: page.locator('input[value="baseUrl"]') });
    await baseRow.locator('td').nth(3).locator('input').fill(localBase);
    if (shots) await page.screenshot({ path: path.join(shots, 'environment-editor.png') });
    await ui('.modal button.primary', { hasText: 'Save' }).click();
    await page.waitForFunction(() => !document.querySelector('.modal .error-text'));
    await ui('.modal button', { hasText: 'Close' }).click();

    const shared = await readFile(envFile, 'utf8');
    assert.ok(!shared.includes('secret\n') && !shared.includes(localBase), 'no secret or local value in the shared file:\n' + shared);
    assert.match(shared, /key: password\n\s+secret: true/);
    let local = '';
    for (let i = 0; i < 40 && !local.includes('password'); i++) {
      await page.waitForTimeout(50);
      local = await readFile(path.join(root, '.apitest', 'local.yaml'), 'utf8').catch(() => '');
    }
    assert.match(local, /password: secret/);
    assert.ok(local.includes(`baseUrl: ${localBase}`), local);
    assert.match(local, /activeEnvironment: /, 'the selected environment is remembered locally');
  });

  await check('requests still resolve secrets from local state', async () => {
    await ui('.view-switch button', { hasText: 'Request' }).click();
    await ui('.tree-row.request', { hasText: 'Sign in' }).click();
    await ui('button.primary', { hasText: 'Send' }).click();
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
  });

  // ---------- M2: tabs, shortcuts, moving, theme ----------
  const tab = (name) => ui('.req-tab', { hasText: name });
  const activeTabName = () => ui('.req-tab.active .req-tab-name').textContent();

  await check('each tab keeps its own draft and response', async () => {
    await ui('.tree-row.request', { hasText: 'Get user' }).click();
    assert.equal(await activeTabName(), 'Get user');
    await ui('.url-input .cm-content').fill('{{baseUrl}}/users/{{userId}}?edited=1');
    await tab('Get user').locator('.req-tab-close.dirty').waitFor();
    await ui('.tree-row.request .dirty-dot').first().waitFor();

    await tab('Sign in').click();
    assert.equal(await urlText(), '{{baseUrl}}/auth/login');
    // The response sent from this tab earlier is still here.
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();

    await tab('Get user').click();
    assert.equal(await urlText(), '{{baseUrl}}/users/{{userId}}?edited=1');
  });

  await check('Ctrl+W closes a tab, confirming unsaved changes', async () => {
    const before = await ui('.req-tab').count();
    await page.keyboard.press('Control+w'); // the confirm dialog is accepted by the test
    await tab('Get user').waitFor({ state: 'detached' });
    assert.equal(await ui('.req-tab').count(), before - 1);
    const yaml = await readFile(path.join(root, 'users', '02-get-user.yaml'), 'utf8');
    assert.ok(!yaml.includes('edited=1'), 'closing without saving leaves the file alone');
  });

  await check('Ctrl+K opens any request by name', async () => {
    await page.keyboard.press('Control+k');
    await ui('.quick-open input').fill('lst usr');
    await ui('.quick-open li.active', { hasText: 'List users' }).waitFor();
    await page.keyboard.press('Enter');
    await ui('.quick-open').waitFor({ state: 'detached' });
    assert.equal(await activeTabName(), 'List users');
  });

  await check('Ctrl+N creates a request next to the active one', async () => {
    await page.keyboard.press('Control+n');
    await ui('.modal input').fill('Ping');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.req-tab.active .req-tab-name')?.textContent === 'Ping');
    assert.ok(existsSync(path.join(root, 'users', 'ping.yaml')));
  });

  await check('Ctrl+Tab cycles through tabs', async () => {
    const first = await activeTabName();
    await page.keyboard.press('Control+Tab');
    assert.notEqual(await activeTabName(), first);
    await page.keyboard.press('Control+Shift+Tab');
    assert.equal(await activeTabName(), first);
  });

  const idOf = async (rel) => (await readFile(path.join(root, rel), 'utf8')).match(/^id: (\S+)/m)?.[1];

  await check('Move to… moves a request and its tab follows', async () => {
    const id = await idOf('users/ping.yaml');
    await ui('.tree-row.request', { hasText: 'Ping' }).click({ button: 'right' });
    await ui('.context-menu button', { hasText: 'Move to' }).click();
    await ui('.modal select').selectOption('');
    await ui('.modal button.primary', { hasText: 'Move' }).click();
    await page.waitForFunction(() => document.querySelector('.req-tab.active')?.getAttribute('title') === 'ping.yaml');
    assert.ok(existsSync(path.join(root, 'ping.yaml')) && !existsSync(path.join(root, 'users', 'ping.yaml')));
    assert.equal(await idOf('ping.yaml'), id, 'the id survives the move');
  });

  await check('drag and drop moves a request into a folder', async () => {
    await ui('.tree-row.request', { hasText: 'Ping' }).dragTo(ui('.tree-row.folder', { hasText: 'Users' }));
    await page.waitForFunction(() => document.querySelector('.req-tab.active')?.getAttribute('title') === 'users/ping.yaml');
    assert.ok(existsSync(path.join(root, 'users', 'ping.yaml')));
  });

  await check('renaming keeps the open tab', async () => {
    await ui('.tree-row.request', { hasText: 'Ping' }).click({ button: 'right' });
    await ui('.context-menu button', { hasText: 'Rename' }).click();
    await ui('.modal input').fill('Pong');
    await page.keyboard.press('Enter');
    await tab('Pong').waitFor();
    await page.waitForFunction(() => document.querySelector('.req-tab.active')?.getAttribute('title') === 'users/pong.yaml');
    assert.equal(await ui('.name-input').inputValue(), 'Pong');
  });

  await check('light and dark themes', async () => {
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    const btn = ui('.theme-btn');
    while (!(await btn.textContent()).includes('Light')) await btn.click();
    assert.equal(await theme(), 'light');
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(255, 255, 255)');
    if (shots) await page.screenshot({ path: path.join(shots, 'light-theme.png') });
    while (!(await btn.textContent()).includes('Dark')) await btn.click();
    assert.equal(await theme(), 'dark');
  });

  await check('open tabs come back after a restart', async () => {
    const names = await ui('.req-tab .req-tab-name').allTextContents();
    const activeName = await activeTabName();
    await page.reload();
    await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
    await page.waitForFunction((n) => document.querySelectorAll('.req-tab').length === n, names.filter((n) => n).length);
    assert.deepEqual(await ui('.req-tab .req-tab-name').allTextContents(), names);
    assert.equal(await activeTabName(), activeName);
  });

  // ---------- M3: variables ----------
  const hoverVar = async (scope, name) => {
    // CodeMirror shows a hover tooltip once the pointer rests on the text (~300 ms).
    // Move onto the token in small steps like a real pointer, and retry if needed.
    for (let attempt = 0; ; attempt++) {
      await page.mouse.move(0, 0);
      await ui('.var-tooltip').waitFor({ state: 'detached', timeout: 2000 }).catch(() => undefined);
      const box = await ui(`${scope} .cm-var`, { hasText: name }).first().boundingBox();
      await page.mouse.move(box.x + 1, box.y + box.height / 2);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
      try {
        await ui('.var-tooltip').waitFor({ timeout: 2000 });
        break;
      } catch (err) {
        if (attempt >= 3) throw err;
      }
    }
    return {
      value: await ui('.var-tooltip-value').textContent().catch(() => ''),
      source: await ui('.var-tooltip-source, .var-tooltip-missing').first().textContent(),
    };
  };

  await check('switching environments changes how variables resolve', async () => {
    await tab('Sign in').click();
    await ui('.request-editor .tabs button', { hasText: 'Body' }).click();
    await ui('.body-editor .cm-var-ok', { hasText: 'username' }).waitFor();
    let base = await hoverVar('.url-input', 'baseUrl');
    assert.equal(base.value, `http://127.0.0.1:${port}/.`);
    assert.equal(base.source, 'from environment (local)');

    await ui('.env-select').selectOption('');
    await ui('.body-editor .cm-var-missing', { hasText: 'username' }).waitFor();
    base = await hoverVar('.url-input', 'baseUrl');
    assert.equal(base.value, 'http://localhost:4010');
    assert.equal(base.source, 'from collection');

    await ui('.env-select').selectOption({ label: 'local' });
    await ui('.body-editor .cm-var-ok', { hasText: 'username' }).waitFor();
  });

  await check('secrets are masked on hover, in the response viewer and in cURL', async () => {
    const pw = await hoverVar('.body-editor', 'password');
    if (shots) await page.screenshot({ path: path.join(shots, 'hover-secret.png') });
    assert.equal(pw.value, '••••••');
    assert.match(pw.source, /secret/);

    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    await ui('.response .tabs button', { hasText: 'Request' }).click();
    const shown = await ui('.response-body').textContent();
    assert.ok(!shown.includes('"secret"') && shown.includes('****'), shown);

    // Record what the app copies instead of using the OS clipboard, which isn't
    // available in every test session (headless agents, locked desktops).
    await app.evaluate(({ clipboard }) => {
      globalThis.__copied = [];
      clipboard.writeText = async (text) => void globalThis.__copied.push(text);
    });
    await ui('button', { hasText: 'Copy as cURL' }).click();
    await ui('button', { hasText: 'Copied' }).waitFor();
    const [curl] = await app.evaluate(() => globalThis.__copied);
    assert.ok(curl?.startsWith('curl') && !curl.includes('"secret"') && curl.includes('****'), curl);
  });

  await check('typing {{ suggests variables', async () => {
    await ui('.url-input .cm-content').click();
    await page.keyboard.press('End');
    await page.keyboard.type('?u={{usern');
    await ui('.cm-tooltip-autocomplete li', { hasText: 'username' }).waitFor();
    if (shots) await page.screenshot({ path: path.join(shots, 'autocomplete.png') });
    await page.waitForTimeout(150); // CodeMirror ignores Enter for ~75 ms after the list opens
    await page.keyboard.press('Enter');
    assert.equal(await urlText(), '{{baseUrl}}/auth/login?u={{username}}');
    await ui('.url-input .cm-var-ok', { hasText: 'username' }).waitFor();
    await page.keyboard.press('Control+w'); // discard (the confirm is accepted)
  });

  await check('globals apply to every request', async () => {
    await ui('button[title^="Variables"]').click();
    await ui('.env-list button', { hasText: 'Globals' }).click();
    // Typing a name into the empty last row adds a row (and a new empty one below it).
    await ui('.env-vars input[aria-label="Variable name"]').last().fill('greeting');
    const greetingRow = ui('.env-vars tbody tr').first();
    await greetingRow.locator('.secret-cell input').fill('hello');
    await ui('.modal button.primary', { hasText: 'Save' }).click();
    await ui('.modal .pass-text', { hasText: 'Saved' }).waitFor();
    await ui('.modal button', { hasText: 'Close' }).click();
    const settings = JSON.parse(await readFile(path.join(userData, 'settings.json'), 'utf8'));
    assert.deepEqual(settings.globals, [{ key: 'greeting', value: 'hello' }]);

    await ui('.tree-row.request', { hasText: 'Health check' }).click();
    await ui('.url-input .cm-content').click();
    await page.keyboard.press('End');
    await page.keyboard.type('?g={{greeting}}');
    const g = await hoverVar('.url-input', 'greeting');
    assert.deepEqual(g, { value: 'hello', source: 'from global' });
    await page.keyboard.press('Control+w');
  });

  await check('collection variables: copy a local value to the shared value', async () => {
    await ui('button[title^="Variables"]').click();
    await ui('.env-list button', { hasText: 'Collection variables' }).click();
    const row = ui('.env-vars tr', { has: page.locator('input[value="baseUrl"]') });
    await row.locator('.secret-cell input').fill('http://shared.example');
    await row.locator('button.copy-up').click();
    assert.equal(await row.locator('input[aria-label="Shared value"]').inputValue(), 'http://shared.example');
    assert.equal(await row.locator('.secret-cell input').inputValue(), '');
    await ui('.modal button.primary', { hasText: 'Save' }).click();
    await ui('.modal .pass-text', { hasText: 'Saved' }).waitFor();
    await ui('.modal button', { hasText: 'Close' }).click();
    const yaml = await readFile(path.join(root, 'collection.yaml'), 'utf8');
    assert.match(yaml, /formatVersion: 1/);
    assert.match(yaml, /key: baseUrl\n\s+value: http:\/\/shared\.example/);
  });

  // ---------- M4: saved responses ----------
  const pdf = demoPdf();
  /** Answers the next native save dialog with `file`, and records the suggested default path. */
  const stubSaveDialog = (file) =>
    app.evaluate(({ dialog }, f) => {
      globalThis.__saveDefault = undefined;
      dialog.showSaveDialog = async (...args) => {
        const opts = args[args.length - 1]; // (window, options) or (options)
        globalThis.__saveDefault = opts?.defaultPath;
        return { canceled: false, filePath: f };
      };
    }, file);

  let reportPath = '';
  await check('a PDF response is saved byte for byte', async () => {
    await page.keyboard.press('Control+n');
    await ui('.modal input').fill('Report PDF');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.req-tab.active .req-tab-name')?.textContent === 'Report PDF');
    await ui('.url-input .cm-content').fill('{{baseUrl}}/files/report.pdf');
    await page.keyboard.press('Control+s');
    reportPath = await ui('.req-tab.active').getAttribute('title'); // where Ctrl+N put it
    await page.keyboard.press('Control+Enter');
    await ui('.binary-body', { hasText: 'application/pdf' }).waitFor();

    const out = path.join(tmp, 'saved-report.pdf');
    await stubSaveDialog(out);
    await ui('.binary-body button', { hasText: 'Save body' }).click();
    await ui('.toast', { hasText: 'Saved' }).waitFor();
    assert.ok((await readFile(out)).equals(pdf), 'saved file is byte-identical');
    const suggested = await app.evaluate(() => globalThis.__saveDefault);
    assert.equal(path.basename(suggested), 'quarterly report.pdf', 'the name comes from Content-Disposition');
  });

  await check('save as example (binary) and see it under the request', async () => {
    await ui('.response-meta button', { hasText: 'Save as example' }).click();
    assert.equal(await ui('.modal input').inputValue(), '200 OK');
    await page.keyboard.press('Enter');
    await ui('.tree-row.example', { hasText: '200 OK' }).waitFor();
    const dir = path.join(root, reportPath.replace(/\.yaml$/, '.examples'));
    assert.ok((await readFile(path.join(dir, '200-ok.body.pdf'))).equals(pdf), 'example body is byte-identical');
  });

  await check('examples round-trip and compare with the last response', async () => {
    await tab('List users').click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    const shownBody = await page.evaluate(() => document.querySelector('.response-body .cm-content')?.textContent);
    await ui('.response-meta button', { hasText: 'Save as example' }).click();
    await ui('.modal input').fill('Users list');
    await page.keyboard.press('Enter');
    await ui('.tree-row.example', { hasText: 'Users list' }).waitFor();

    // Round trip: the file holds exactly the body that was shown.
    const exFile = YAML.parse(await readFile(path.join(root, 'users', '03-list-users.examples', 'users-list.yaml'), 'utf8'));
    assert.equal(JSON.stringify(JSON.parse(exFile.response.body)).replace(/\s/g, ''), shownBody.replace(/\s/g, ''));

    await ui('.tree-row.example', { hasText: 'Users list' }).click();
    await ui('.modal', { hasText: 'Read-only' }).waitFor();
    await ui('.modal .tabs button', { hasText: 'Compare with last response' }).click();
    await ui('.diff-toolbar', { hasText: 'Bodies are identical' }).waitFor();
    await ui('.modal button', { hasText: 'Close' }).click();

    // Change the data, send again: now the example differs from the last response.
    await tab('Create user').click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '201' }).waitFor();
    await tab('List users').click();
    await page.keyboard.press('Control+Enter');
    await page.waitForFunction(() => !document.querySelector('.req-tab.active .req-tab-busy'));
    await ui('.tree-row.example', { hasText: 'Users list' }).click();
    await ui('.modal .tabs button', { hasText: 'Compare with last response' }).click();
    await ui('.diff-toolbar', { hasText: 'changed line' }).waitFor();
    await ui('.diff-row.added, .diff-row.changed').first().waitFor();
    if (shots) await page.screenshot({ path: path.join(shots, 'example-compare.png') });
    await ui('.modal button', { hasText: 'Close' }).click();
  });

  await check('the last response comes back after a restart', async () => {
    await page.reload();
    await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
    await tab('Report PDF').click();
    await ui('.banner.info', { hasText: 'Last response' }).waitFor();
    await ui('.binary-body').waitFor();
    // Its body is still saveable byte for byte (from .apitest/cache).
    const out = path.join(tmp, 'from-cache.pdf');
    await stubSaveDialog(out);
    await ui('.binary-body button', { hasText: 'Save body' }).click();
    await ui('.toast', { hasText: 'Saved' }).waitFor();
    assert.ok((await readFile(out)).equals(pdf));
    assert.ok(existsSync(path.join(root, '.apitest', 'cache', 'responses')));
  });

  await check('history: compare two sends, and send one again', async () => {
    await ui('.view-switch button', { hasText: 'History' }).click();
    const lists = ui('.history-list li', { hasText: 'List users' });
    await lists.nth(0).locator('input[type="checkbox"]').check();
    await lists.nth(1).locator('input[type="checkbox"]').check();
    await ui('.history button.primary', { hasText: 'Compare (2/2)' }).click();
    await ui('.modal', { hasText: 'Compare responses' }).waitFor();
    await ui('.diff-toolbar', { hasText: 'changed line' }).waitFor();
    await ui('.modal button', { hasText: 'Close' }).click();

    const before = await ui('.req-tab').count();
    await lists.nth(0).locator('button.resend').click();
    await ui('.req-tab.active.unsaved').waitFor();
    assert.equal(await ui('.req-tab').count(), before + 1);
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    await page.keyboard.press('Control+w'); // an unsaved copy: discard it
  });

  await check('delete moves the request away', async () => {
    await ui('.view-switch button', { hasText: 'Request' }).click();
    await ui('.tree-row.request', { hasText: 'Health check' }).click({ button: 'right' });
    await ui('.context-menu button', { hasText: 'Delete' }).click();
    await ui('.tree-row.request', { hasText: 'Health check' }).waitFor({ state: 'detached' });
    assert.ok(!existsSync(path.join(root, 'health-check.yaml')));
  });

  // ---------- M5 and M6: OAuth 2.0, cookies, scripts, snippets, settings ----------
  const m5 = path.join(root, 'm5');
  const yamlFile = (name, text) => writeFile(path.join(m5, name), text.trimStart());

  await check('OAuth 2.0 client credentials: token fetched, cached, masked', async () => {
    await mkdir(m5, { recursive: true });
    await yamlFile('folder.yaml', 'name: M5\n');
    await yamlFile(
      '01-oauth-me.yaml',
      `
name: OAuth me
method: GET
url: "{{baseUrl}}/oauth/me"
auth:
  type: oauth2
  grant: client_credentials
  tokenUrl: "{{baseUrl}}/oauth/token"
  clientId: demo-client
  clientSecret: demo-secret
assert:
  - status: 200
`,
    );
    await yamlFile(
      '02-cookie-login.yaml',
      `
name: Cookie login
method: POST
url: "{{baseUrl}}/cookie/login"
body:
  type: json
  content:
    username: admin
    password: secret
`,
    );
    await yamlFile('03-cookie-me.yaml', 'name: Cookie me\nmethod: GET\nurl: "{{baseUrl}}/cookie/me"\n');
    await yamlFile(
      '04-signed.yaml',
      `
name: Signed payment
method: POST
url: "{{baseUrl}}/signed"
body:
  type: json
  content:
    amount: 10
scripts:
  pre: |
    const timestamp = String(Date.now());
    at.request.headers['X-Timestamp'] = timestamp;
    at.request.headers['X-Signature'] = at.crypto.hmacSha256('demo-signing-key', timestamp + '.' + at.request.body);
    console.log('signed at', timestamp);
  post: |
    at.test('signature accepted', () => at.expect(at.response.json().verified).toBe(true));
    at.environment.set('lastSigned', 'yes');
`,
    );
    await yamlFile('05-loop.yaml', `name: Endless loop\nmethod: GET\nurl: "{{baseUrl}}/users"\nscripts:\n  pre: "while (true) {}"\n`);
    await ui('.tree-row.request', { hasText: 'Endless loop' }).waitFor();

    await ui('.tree-row.request', { hasText: 'OAuth me' }).click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    await ui('.response .tabs button', { hasText: 'Request' }).click();
    await ui('.header-table td', { hasText: 'Bearer ****' }).waitFor();
    await ui('.request-editor .tabs button', { hasText: 'Auth' }).click();
    assert.equal(await ui('select[aria-label="Auth type"]').inputValue(), 'oauth2');
    await ui('.token-panel', { hasText: 'Token valid' }).waitFor();
    // The token lives in .apitest/tokens.json only: never in history or the request file.
    const tokens = JSON.parse(await readFile(path.join(root, '.apitest', 'tokens.json'), 'utf8'));
    const token = Object.values(tokens)[0].accessToken;
    assert.ok(token);
    assert.ok(!(await readFile(path.join(userData, 'history.json'), 'utf8')).includes(token), 'token masked in history');
    assert.ok(!(await readFile(path.join(m5, '01-oauth-me.yaml'), 'utf8')).includes(token));
  });

  await check('OAuth 2.0 authorization code: sign-in window, PKCE, token', async () => {
    await yamlFile(
      '06-oauth-code.yaml',
      `
name: OAuth code
method: GET
url: "{{baseUrl}}/oauth/me"
auth:
  type: oauth2
  grant: authorization_code
  authUrl: "{{baseUrl}}/oauth/authorize"
  tokenUrl: "{{baseUrl}}/oauth/token"
  clientId: demo-client
  redirectUri: http://localhost:8765/callback
`,
    );
    await ui('.tree-row.request', { hasText: 'OAuth code' }).click();
    await ui('.request-editor .tabs button', { hasText: 'Auth' }).click();
    await ui('.token-panel', { hasText: 'No token yet' }).waitFor();
    const windows = app.windows().length;
    await ui('.token-panel button', { hasText: 'Get new token' }).click();
    // The demo server signs in at once and redirects back; the window catches it and closes.
    await ui('.token-panel', { hasText: 'Token valid' }).waitFor({ timeout: 10000 });
    assert.equal(app.windows().length, windows, 'the sign-in window closed');
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
  });

  await check('code snippet: Python, secrets masked until shown', async () => {
    await ui('.req-tab', { hasText: 'OAuth me' }).click();
    await ui('.code-btn').click();
    await ui('.modal button[role="tab"]', { hasText: 'Python (requests)' }).click();
    await ui('[data-testid="snippet-code"] .cm-content', { hasText: 'requests.request' }).waitFor();
    assert.match(await ui('[data-testid="snippet-code"] .cm-content').textContent(), /Bearer \*\*\*\*/);
    await ui('.modal input[aria-label="Show secrets"]').check();
    await page.waitForFunction(() => !document.querySelector('[data-testid="snippet-code"] .cm-content')?.textContent?.includes('****'));
    await ui('.modal button', { hasText: 'Close' }).click();
  });

  await check('cookies: login keeps the session, viewer shows it, delete logs out', async () => {
    await ui('.tree-row.request', { hasText: 'Cookie login' }).click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor(); // the 303 was followed to /cookie/me
    await ui('.tree-row.request', { hasText: 'Cookie me' }).click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    assert.ok(existsSync(path.join(root, '.apitest', 'cookies.json')));

    await ui('.topbar button', { hasText: 'Cookies' }).click();
    const row = ui('[data-testid="cookie-table"] tr', { hasText: 'session' });
    await row.waitFor();
    await row.locator('button[title="Delete"]').click();
    await row.waitFor({ state: 'detached' });
    await ui('.modal-header button[title="Close"]').click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '401' }).waitFor();
  });

  await check('pre-request script signs, post-response test passes, console shows logs', async () => {
    await ui('.tree-row.request', { hasText: 'Signed payment' }).click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    await ui('.response .tabs button', { hasText: 'Tests' }).click();
    await ui('.test-list li.pass', { hasText: 'signature accepted' }).waitFor();
    await ui('.response .tabs button', { hasText: 'Console' }).click();
    await ui('[data-testid="console"] li', { hasText: 'signed at' }).waitFor();
    // at.environment.set is saved as a local value, never in the shared environment file.
    const local = await readFile(path.join(root, '.apitest', 'local.yaml'), 'utf8');
    assert.match(local, /lastSigned: yes/);
    assert.ok(!(await readFile(envFile, 'utf8')).includes('lastSigned'));
  });

  await check('an endless loop in a script is stopped at 5 s', async () => {
    await ui('.tree-row.request', { hasText: 'Endless loop' }).click();
    const t0 = Date.now();
    await page.keyboard.press('Control+Enter');
    await ui('.banner.error', { hasText: 'ran longer than 5 s' }).waitFor({ timeout: 15000 });
    assert.ok(Date.now() - t0 < 12000, 'stopped in time');
  });

  await check('Scripts tab edits the request file', async () => {
    await ui('.request-editor .tabs button', { hasText: 'Scripts' }).click();
    await ui('.scripts-editor .cm-content', { hasText: 'while (true)' }).waitFor();
    await ui('.scripts-editor button.seg', { hasText: 'Post-response' }).click();
    await ui('.scripts-editor .link-btn', { hasText: 'Status is 200' }).click();
    await page.keyboard.press('Control+s');
    await ui('.toast', { hasText: 'Saved' }).waitFor();
    const yaml = YAML.parse(await readFile(path.join(m5, '05-loop.yaml'), 'utf8'));
    assert.equal(yaml.scripts.pre, 'while (true) {}');
    assert.match(yaml.scripts.post, /at\.test\('status is 200'/);
  });

  const folderPage = ui('[data-testid="folder-page"]');

  await check('clicking a folder opens its page; a folder script is saved in folder.yaml', async () => {
    await ui('.tree-row.folder', { hasText: 'M5' }).click();
    await folderPage.locator('.page-name', { hasText: 'M5' }).waitFor();
    await ui('.req-tab.page-tab.active', { hasText: 'M5' }).waitFor();
    await folderPage.locator('.tabs button', { hasText: 'Scripts' }).click();
    await folderPage.locator('.scripts-editor .cm-content').fill("at.request.headers['X-Folder'] = 'yes';");
    await ui('.req-tab.page-tab .req-tab-close.dirty').waitFor();
    await page.keyboard.press('Control+s');
    await ui('.toast', { hasText: 'Saved' }).waitFor();
    await ui('.req-tab.page-tab .req-tab-close.dirty').waitFor({ state: 'detached' });
    const folder = YAML.parse(await readFile(path.join(m5, 'folder.yaml'), 'utf8'));
    assert.equal(folder.scripts.pre, "at.request.headers['X-Folder'] = 'yes';");
    assert.equal(folder.name, 'M5');
  });

  await check('folder variables: shared in folder.yaml, secrets local, used by requests inside', async () => {
    await folderPage.locator('.tabs button', { hasText: 'Variables' }).click();
    const rows = folderPage.locator('table.env-vars tbody tr');
    await rows.last().locator('input[aria-label="Variable name"]').fill('who');
    await rows.nth(0).locator('input[aria-label="Shared value"]').fill('folder');
    await rows.last().locator('input[aria-label="Variable name"]').fill('folderSecret');
    await rows.nth(1).locator('input[aria-label="Secret"]').check();
    await rows.nth(1).locator('input[aria-label="Local value"]').fill('top-secret-folder');
    const dirtyPage = ui('.req-tab.page-tab .req-tab-close.dirty');
    await dirtyPage.waitFor();
    await page.keyboard.press('Control+s');
    await dirtyPage.waitFor({ state: 'detached' });
    const text = await readFile(path.join(m5, 'folder.yaml'), 'utf8');
    assert.deepEqual(YAML.parse(text).variables, [{ key: 'who', value: 'folder' }, { key: 'folderSecret', secret: true }]);
    assert.ok(!text.includes('top-secret-folder'), 'the secret stays out of folder.yaml');
    assert.match(await readFile(path.join(root, '.apitest', 'local.yaml'), 'utf8'), /folderSecret: top-secret-folder/);

    // A request inside the folder resolves them; its script sets a global.
    await yamlFile(
      '07-who.yaml',
      `
name: Who
method: GET
url: "{{baseUrl}}/echo"
params:
  who: "{{who}}"
headers:
  X-Secret: "{{folderSecret}}"
scripts:
  post: at.globals.set('smokeGlobal', at.response.json().query.who);
`,
    );
    await ui('.tree-row.request', { hasText: 'Who' }).click();
    await page.keyboard.press('Control+Enter');
    await ui('.response-meta .status-pill', { hasText: '200' }).waitFor();
    await ui('.response .tabs button', { hasText: 'Raw' }).click();
    const raw = await ui('pre.raw').textContent();
    assert.match(raw, /"who":\s*"folder"/);
    assert.match(raw, /"x-folder":\s*"yes"/, 'the folder script ran');
    assert.ok(!raw.includes('top-secret-folder'), 'the folder secret is masked');
    const settings = JSON.parse(await readFile(path.join(userData, 'settings.json'), 'utf8'));
    assert.deepEqual(
      settings.globals.find((g) => g.key === 'smokeGlobal'),
      { key: 'smokeGlobal', value: 'folder' },
      'at.globals.set saved a global',
    );
  });

  await check('the collection page edits collection.yaml', async () => {
    const before = YAML.parse(await readFile(path.join(root, 'collection.yaml'), 'utf8'));
    await ui('button.collection-name').click();
    await folderPage.locator('.page-name', { hasText: 'Demo API' }).waitFor();
    await folderPage.locator('textarea[aria-label="Description"]').fill('Smoke test collection');
    const dirtyPage = ui('.req-tab.page-tab .req-tab-close.dirty');
    await dirtyPage.waitFor();
    await page.keyboard.press('Control+s');
    await dirtyPage.waitFor({ state: 'detached' });
    const after = YAML.parse(await readFile(path.join(root, 'collection.yaml'), 'utf8'));
    assert.equal(after.description, 'Smoke test collection');
    assert.deepEqual(after.auth, before.auth, 'auth kept');
    assert.ok(after.variables.some((v) => v.key === 'baseUrl'), 'variables kept');
    await page.keyboard.press('Control+w');
    await ui('.req-tab.page-tab', { hasText: 'Demo API' }).waitFor({ state: 'detached' });
  });

  await check('Settings → Network is saved for this machine', async () => {
    await ui('.topbar button', { hasText: 'Settings' }).click();
    await ui('.modal input[aria-label="Verify TLS certificates"]').uncheck();
    await ui('.modal .warn-text', { hasText: 'man-in-the-middle' }).waitFor();
    await ui('.modal input[type="radio"]').last().check(); // no proxy
    await ui('.modal button.primary', { hasText: 'Save' }).click();
    await ui('.toast', { hasText: 'Settings saved' }).waitFor();
    const settings = JSON.parse(await readFile(path.join(userData, 'settings.json'), 'utf8'));
    assert.equal(settings.network.verifyTls, false);
    assert.equal(settings.network.proxyMode, 'none');
    // Back to verifying, so the rest of the run is unaffected.
    await ui('.topbar button', { hasText: 'Settings' }).click();
    await ui('.modal input[aria-label="Verify TLS certificates"]').check();
    await ui('.modal button.primary', { hasText: 'Save' }).click();
    await ui('.modal').waitFor({ state: 'detached' });
  });

  await check('M5/M6 test folder removed', async () => {
    while ((await ui('.req-tab', { hasText: /OAuth|Cookie|Signed|Endless/ }).count()) > 0) {
      await ui('.req-tab', { hasText: /OAuth|Cookie|Signed|Endless/ }).first().click();
      await page.keyboard.press('Control+w');
    }
    await rm(m5, { recursive: true, force: true });
    await ui('.tree-row.folder', { hasText: 'M5' }).waitFor({ state: 'detached' });
  });

  // Native file dialogs can't be clicked, so replace them in the main process.
  const pickFiles = (files) =>
    app.evaluate(({ dialog }, f) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: f });
    }, files);
  const importDir = path.resolve(here, '../../../examples/import');

  // ---------- M7: data-driven runs, retries, HTML report ----------
  const m7 = path.join(root, 'm7');
  await check('runner: a data file runs every row; retries show their attempts', async () => {
    await mkdir(m7, { recursive: true });
    await writeFile(path.join(m7, 'folder.yaml'), 'name: M7\n');
    // Fails the first time for each user, so every iteration has one failure to re-run.
    await writeFile(path.join(m7, '01-flaky.yaml'), 'name: Flaky once\nmethod: GET\nurl: "{{baseUrl}}/flaky?key=m7-{{fullName}}&fail=1"\nauth:\n  type: none\nassert:\n  - status: 200\n');
    await writeFile(
      path.join(m7, '02-retry.yaml'),
      'name: Retried\nmethod: GET\nurl: "{{baseUrl}}/flaky?key=m7-retry-{{fullName}}&fail=2"\nauth:\n  type: none\nassert:\n  - status: 200\nretries:\n  count: 2\n  delayMs: 10\n  statuses: [503]\n',
    );
    await ui('.tree-row.folder', { hasText: 'M7' }).waitFor();
    await ui('.env-select').selectOption('local');
    await ui('.view-switch button', { hasText: 'Runner' }).click();
    await ui('.runner select').first().selectOption('');
    await pickFiles([path.resolve(here, '../../../examples/data/users.csv')]);
    await ui('.runner button', { hasText: 'Data file…' }).click();
    await ui('.data-chip', { hasText: 'users.csv' }).waitFor();
    assert.match(await ui('.data-chip').textContent(), /3 rows · fullName/);
    assert.equal(await ui('.runner input[aria-label="Iterations"]').getAttribute('placeholder'), '3');
    await ui('.runner button.primary', { hasText: 'Run' }).click();
    await ui('.run-summary').waitFor({ timeout: 30000 });
    assert.match(await ui('.run-summary').textContent(), /Iterations: 3/);
    assert.equal(await ui('.run-list li.run-iteration').count(), 3);
    assert.equal(await ui('.run-list li.pass', { hasText: 'Create user' }).count(), 3);
    assert.equal(await ui('.run-list li.fail', { hasText: 'Flaky once' }).count(), 3);
    assert.equal(await ui('.run-list li.pass', { hasText: 'Retried' }).count(), 3);
    assert.equal(await ui('.run-list li', { hasText: 'Retried' }).locator('.attempts', { hasText: '3 attempts' }).count(), 3);
  });

  await check('runner: failures only, and re-run the failed requests', async () => {
    await ui('.run-filter input').check();
    assert.equal(await ui('.run-list li.pass').count(), 0, 'passed requests are hidden');
    assert.ok((await ui('.run-list li.fail', { hasText: 'Flaky once' }).count()) === 3);
    await ui('.run-filter input').uncheck();
    await ui('.run-summary button', { hasText: 'Re-run failed' }).click();
    await ui('.run-summary').waitFor({ timeout: 30000 });
    // Only failed requests ran again; this time the flaky ones pass.
    assert.equal(await ui('.run-list li', { hasText: 'Create user' }).count(), 0);
    assert.equal(await ui('.run-list li.pass', { hasText: 'Flaky once' }).count(), 3);
  });

  await check('runner: export an HTML report with secrets masked', async () => {
    const out = path.join(tmp, 'run-report.html');
    await stubSaveDialog(out);
    await ui('.run-summary button', { hasText: 'Export HTML' }).click();
    await ui('.runner p.muted', { hasText: 'run-report.html' }).waitFor();
    assert.ok((await app.evaluate(() => globalThis.__saveDefault)).endsWith('report.html'));
    const html = await readFile(out, 'utf8');
    assert.match(html, /^<!doctype html>/);
    assert.ok(html.includes('<dt>Data file</dt><dd>users.csv</dd>'));
    assert.ok(html.includes('<h2>Iteration 3 '));
    assert.ok(!/password&quot;:\s*&quot;secret/.test(html), 'the password secret is masked');
  });

  await check('request settings edit the request’s own retries', async () => {
    await ui('.tree-row.request', { hasText: 'Retried' }).click();
    await ui('.request-editor .tabs button', { hasText: 'Settings' }).click();
    const count = ui('.request-editor input[aria-label="Request retries"]');
    assert.equal(await count.inputValue(), '2');
    assert.equal(await ui('.request-editor input[aria-label="Request retry on status"]').inputValue(), '503');
    await count.fill('4');
    await ui('.request-editor input[aria-label="Request retry on status"]').fill('502, 503');
    await page.keyboard.press('Control+s');
    await ui('.dirty-dot').waitFor({ state: 'detached' });
    const saved = YAML.parse(await readFile(path.join(m7, '02-retry.yaml'), 'utf8'));
    assert.deepEqual(saved.retries, { count: 4, delayMs: 10, statuses: [502, 503] });
    await page.keyboard.press('Control+w');
  });

  await check('M7 test folder removed', async () => {
    await ui('.view-switch button', { hasText: 'Runner' }).click();
    await ui('.data-chip button[aria-label="Remove data file"]').click();
    await rm(m7, { recursive: true, force: true });
    await ui('.tree-row.folder', { hasText: 'M7' }).waitFor({ state: 'detached' });
  });

  // ---------- export as an apitest bundle ----------
  const bundleFile = path.join(tmp, 'demo-api.apitest.json');

  await check('Export folder… preselects the folder', async () => {
    await ui('.tree-row.folder', { hasText: 'Users' }).click({ button: 'right' });
    await ui('.context-menu button', { hasText: 'Export folder' }).click();
    assert.equal(await ui('.modal select[aria-label="What to export"]').inputValue(), 'users');
    await ui('.modal button', { hasText: 'Cancel' }).click();
  });

  await check('export the collection as an apitest bundle, without secrets', async () => {
    await stubSaveDialog(bundleFile);
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'Export collection' }).click();
    assert.ok(await ui('.export-envs input[type="checkbox"]').first().isChecked(), 'environments are included by default');
    await ui('.modal button.primary', { hasText: 'Export' }).click();
    await ui('.modal', { hasText: 'Exported “Demo API”' }).waitFor();
    assert.equal(path.basename(await app.evaluate(() => globalThis.__saveDefault)), 'demo-api.apitest.json');
    await ui('.modal button', { hasText: 'Done' }).click();

    const text = await readFile(bundleFile, 'utf8');
    const bundle = JSON.parse(text);
    assert.equal(bundle.apitestBundle, 1);
    assert.ok(!Object.keys(bundle.files).some((p) => p.startsWith('.apitest')), 'no local state');
    assert.ok(!text.includes(`127.0.0.1:${port}/.`), 'no local values');
    assert.ok(!/value: secret\b/.test(text) && !text.includes('"secret"'), 'no secret values');
    assert.ok(Object.keys(bundle.files).some((p) => p.endsWith('200-ok.body.pdf')), 'binary example included');
  });

  await check('import the bundle back: the same collection, byte for byte', async () => {
    const originalRequests = await ui('.tree-row.request').count();
    await pickFiles([bundleFile]);
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'Postman, OpenAPI or Swagger file' }).click();
    await ui('.modal', { hasText: 'apitest bundle' }).waitFor();
    await ui('.modal button.primary', { hasText: 'Create collection' }).click();
    await page.waitForFunction(() => document.querySelector('.collection-name')?.getAttribute('title')?.endsWith('demo-api'));
    assert.equal(await ui('.tree-row.request').count(), originalRequests);
    const copyRoot = path.join(tmp, 'demo-api');
    assert.ok((await readFile(path.join(copyRoot, reportPath.replace(/\.yaml$/, '.examples'), '200-ok.body.pdf'))).equals(pdf));
    assert.equal(await idOf(reportPath), YAML.parse(await readFile(path.join(copyRoot, reportPath), 'utf8')).id, 'ids are kept');
  });

  await check('import a Postman collection as a new collection', async () => {
    await pickFiles([path.join(importDir, 'demo-api.postman_collection.json')]);
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'Postman, OpenAPI or Swagger file' }).click();
    await ui('.modal', { hasText: 'Postman collection v2.1' }).waitFor();
    await ui('.import-summary', { hasText: '5 requests in 1 folder, 1 saved example' }).waitFor();
    // The open collection was not imported from this file: no "Update" choice.
    assert.equal(await ui('.import-mode').count(), 0);
    assert.equal(await ui('.dest-path').textContent(), tmp, 'defaults to the folder next to the open collection');
    await ui('.modal button.primary', { hasText: 'Create collection' }).click();
    await ui('.collection-name', { hasText: 'Demo API (Postman)' }).waitFor();
    assert.ok(existsSync(path.join(tmp, 'demo-api-postman', '02-users', '01-create-user.yaml')));
    assert.equal(await ui('.tree-row.request').count(), 5);
    // The Postman saved response became an example under "Get user".
    assert.ok(existsSync(path.join(tmp, 'demo-api-postman', '02-users', '02-get-user.examples', 'user-found.yaml')));
  });

  await check('importing the same file again updates the open collection', async () => {
    // A change of your own that the update must keep.
    const getUser = path.join(tmp, 'demo-api-postman', '02-users', '02-get-user.yaml');
    await writeFile(getUser, (await readFile(getUser, 'utf8')) + 'timeoutMs: 4321\n');
    await pickFiles([path.join(importDir, 'demo-api.postman_collection.json')]);
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'Postman, OpenAPI or Swagger file' }).click();
    await ui('.import-mode').waitFor();
    assert.ok(await ui('.import-mode input[type="radio"]').first().isChecked(), 'Update is the default');
    await ui('.modal button.primary', { hasText: 'Update collection' }).click();
    await ui('.toast', { hasText: 'Updated: 0 requests updated, 0 requests added' }).waitFor();
    assert.equal(await ui('.tree-row.request').count(), 5, 'nothing duplicated');
    assert.match(await readFile(getUser, 'utf8'), /timeoutMs: 4321/);
  });

  await check('import a Postman environment into the open collection', async () => {
    // Same environment as the example, pointed at this test's server.
    const env = path.join(tmp, 'local.postman_environment.json');
    const text = await readFile(path.join(importDir, 'demo-api.postman_environment.json'), 'utf8');
    await writeFile(env, text.replace('http://localhost:4010', `http://127.0.0.1:${port}`));
    await pickFiles([env]);
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'Postman, OpenAPI or Swagger file' }).click();
    await ui('.modal button.primary', { hasText: 'Add environments' }).click();
    await ui('.env-select option', { hasText: 'Demo local' }).waitFor({ state: 'attached' });
  });

  await check('imported collection runs green', async () => {
    await ui('.env-select').selectOption('Demo local');
    await ui('.view-switch button', { hasText: 'Runner' }).click();
    await ui('.runner button.primary', { hasText: 'Run' }).click();
    await ui('.run-summary', { hasText: 'All passed' }).waitFor({ timeout: 15000 });
    assert.match(await ui('.run-summary').textContent(), /Requests: 5\/5 passed/);
  });

  await check('import shows notes for an OpenAPI file', async () => {
    await pickFiles([path.join(importDir, 'demo-api.openapi.yaml')]);
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'Postman, OpenAPI or Swagger file' }).click();
    await ui('.modal', { hasText: 'OpenAPI 3.0.3' }).waitFor();
    await ui('.import-warnings li', { hasText: '{{token}}' }).waitFor();
    if (shots) await page.screenshot({ path: path.join(shots, 'import-dialog.png') });
    await ui('.modal button', { hasText: 'Cancel' }).click();
  });

  await check('unrecognized files give a clear error', async () => {
    const bad = path.join(tmp, 'not-an-export.json');
    await writeFile(bad, '{"hello": "world"}');
    await pickFiles([bad]);
    await ui('button', { hasText: 'Import / Export ▾' }).click();
    await ui('.dropdown button', { hasText: 'Postman, OpenAPI or Swagger file' }).click();
    await ui('.toast.error', { hasText: 'not-an-export.json: Unrecognized file' }).waitFor();
  });

  // ---------- M8: first run ----------
  // ---------- M9: git (the app reads git; the test plays the person's git tool) ----------
  const gitCli = (...args) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  let hasGit = true;
  try {
    execFileSync('git', ['--version']);
  } catch {
    hasGit = false;
  }

  if (hasGit) {
    await check('git: branch and changed files of a collection in a repository', async () => {
      gitCli('init', '-q', '-b', 'main');
      gitCli('add', '-A');
      gitCli('commit', '-q', '-m', 'collection');
      // Back to the demo collection (an import step opened another one).
      await app.evaluate(({ dialog }, f) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
      }, root);
      await ui('.topbar button', { hasText: 'Open…' }).click();
      await ui('.collection-name', { hasText: 'Demo API' }).waitFor();
      await ui('.git-line', { hasText: 'no changes' }).waitFor({ timeout: 10_000 });
      // A save in the app: the git line and the request's row show the change.
      await ui('.tree-row.request', { hasText: 'Get user' }).first().click();
      await ui('input[aria-label="Request name"]').fill('Get user (git)');
      await page.keyboard.press('Control+s');
      await ui('.git-line', { hasText: '⎇ main' }).locator('.git-changed', { hasText: '1 changed' }).waitFor({ timeout: 10_000 });
      await ui('.tree-row.request', { hasText: 'Get user (git)' }).locator('.git-mark', { hasText: 'M' }).waitFor();
      // Committing in another tool: the app notices (it watches .git) and the change is gone.
      gitCli('commit', '-q', '-am', 'rename');
      await ui('.git-line', { hasText: 'no changes' }).waitFor({ timeout: 10_000 });
      assert.equal(await ui('.tree-row .git-mark').count(), 0);
    });

    await check('git: a file with conflict markers is reported, not skipped', async () => {
      const file = path.join(root, 'users', '02-get-user.yaml');
      const good = await readFile(file, 'utf8');
      await writeFile(file, `<<<<<<< HEAD\n${good}=======\n${good.replace('Get user (git)', 'Get user (theirs)')}>>>>>>> origin/main\n`);
      await ui('[role=alert][aria-label="Merge conflict"]', { hasText: 'users/02-get-user.yaml' }).waitFor({ timeout: 10_000 });
      await ui('.load-errors', { hasText: 'Merge conflict' }).waitFor();
      await writeFile(file, good);
      await ui('[aria-label="Merge conflict"]').waitFor({ state: 'detached', timeout: 10_000 });
      await ui('.tree-row.request', { hasText: 'Get user (git)' }).waitFor();
    });

    await check('git: the commit check finds a secret in a shared file without showing it', async () => {
      const local = YAML.parse(await readFile(path.join(root, '.apitest', 'local.yaml'), 'utf8'));
      const secretValue = Object.values(local.environments ?? {}).map((e) => e.password).find(Boolean);
      assert.ok(secretValue, 'the environment password is a local secret by now');
      await writeFile(path.join(root, 'notes.txt'), `login with ${secretValue}\n`);
      await ui('.git-line').click();
      const dlg = ui('[role=dialog][aria-label="Git"]');
      await dlg.locator('.git-files li', { hasText: 'notes.txt' }).waitFor();
      await dlg.locator('button', { hasText: 'Check before commit' }).click();
      const problems = dlg.locator('[aria-label="Commit check problems"]');
      await problems.locator('li', { hasText: 'notes.txt contains the value of password (environment local)' }).waitFor();
      // The problems name the variable, never the value (the demo's value is the word "secret", so match whole words).
      const shown = await problems.innerText();
      assert.equal(new RegExp(`\\b${secretValue}\\b`).test(shown), false, 'the value is never shown');
      await rm(path.join(root, 'notes.txt'));
      await dlg.locator('button', { hasText: 'Check before commit' }).click();
      await dlg.locator('.pass-text', { hasText: 'Nothing local would be committed' }).waitFor();
      await dlg.locator('.modal-footer button', { hasText: 'Close' }).click();
    });
  }

  await check('first run: welcome screen, sample collection, getting started', async () => {
    // A second app with fresh settings, like a new install.
    const freshData = path.join(tmp, 'fresh-user-data');
    await mkdir(freshData, { recursive: true });
    const app2 = await electron.launch({
      ...(installedExe ? { executablePath: installedExe, args: [] } : { args: [appDir], cwd: appDir }),
      env: { ...process.env, APITEST_USER_DATA: freshData, ELECTRON_RENDERER_URL: '' },
    });
    try {
      const page2 = await app2.firstWindow();
      await page2.locator('.welcome-card', { hasText: 'Try the sample collection' }).waitFor();
      assert.equal(await page2.locator('.welcome-recent').count(), 0, 'nothing recent on a new install');
      await app2.evaluate(({ dialog }, f) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
      }, tmp);
      await page2.locator('.welcome-card', { hasText: 'Try the sample collection' }).click();
      await page2.locator('.collection-name', { hasText: 'Sample API' }).waitFor();
      assert.ok(existsSync(path.join(tmp, 'apitest-sample', 'collection.yaml')));
      assert.equal(await page2.locator('.env-select').inputValue() !== '', true, 'the httpbin environment is selected');
      const gs = page2.locator('.getting-started');
      await gs.waitFor();
      assert.match(await gs.textContent(), /1 of 4 done/);
      await gs.locator('button[aria-label="Hide getting started"]').click();
      await gs.waitFor({ state: 'detached' });
      const settings = JSON.parse(await readFile(path.join(freshData, 'settings.json'), 'utf8'));
      assert.equal(settings.onboarding.dismissed, true);
      assert.deepEqual(settings.recentCollections, [path.join(tmp, 'apitest-sample')]);
    } finally {
      await Promise.race([app2.close().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
    }
  });

  console.log('\nSmoke test passed.');
} catch (err) {
  console.log('FAILED');
  const toasts = await page.locator('.toast').allTextContents().catch(() => []);
  if (toasts.length) console.log('Visible toast:', toasts.join(' | '));
  if (shots) await page.screenshot({ path: path.join(shots, 'failure.png') }).catch(() => undefined);
  console.error(err);
  process.exitCode = 1;
} finally {
  // A failed step can leave unsaved tabs, whose "unsaved changes" guard blocks a normal close.
  const closed = await Promise.race([app.close().then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
  if (!closed) app.process().kill();
  server.closeAllConnections?.(); // keep-alive connections would hold close() open
  server.close();
  if (!process.env.SMOKE_KEEP) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  else console.log(`Kept ${tmp}`);
}

// Don't let a stray handle (an Electron child, a socket) keep the test alive.
process.exit(process.exitCode ?? 0);
