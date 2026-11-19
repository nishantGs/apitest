// Installs the Windows installer from release/ silently into a temporary
// folder, runs the full smoke test against the installed apitest.exe, then
// uninstalls it. Checks what a user gets from `npm run desktop:dist`:
// the installer, the packaged app (asar, QuickJS WebAssembly, native
// dialogs) and the uninstaller.
//
//   npm run desktop:dist
//   npm run test:installed -w @apitest/desktop
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

if (process.platform !== 'win32') {
  console.log('The installer test runs on Windows only.');
  process.exit(0);
}

const here = import.meta.dirname;
const release = path.resolve(here, '../release');
const setup = (await readdir(release).catch(() => [])).filter((f) => /^apitest-setup-.*\.exe$/.test(f)).sort().pop();
if (!setup) {
  console.error('No release/apitest-setup-*.exe. Build it first: npm run desktop:dist');
  process.exit(1);
}

const run = (file, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const p = spawn(file, args, { stdio: 'inherit', windowsVerbatimArguments: true, ...opts });
    p.on('error', reject);
    p.on('exit', (code) => resolve(code ?? 1));
  });

const tmp = await mkdtemp(path.join(tmpdir(), 'apitest-install-'));
const dir = path.join(tmp, 'apitest');
const exe = path.join(dir, 'apitest.exe');
let failed = false;
try {
  console.log(`Installing ${setup} into ${dir} ...`);
  // NSIS: /S silent, /D= install folder (must come last, unquoted).
  const code = await run(path.join(release, setup), ['/S', '/currentuser', `/D=${dir}`]);
  assert.equal(code, 0, `installer exit code ${code}`);
  assert.ok(existsSync(exe), 'apitest.exe was installed');
  const uninstaller = (await readdir(dir)).find((f) => /^Uninstall .*\.exe$/i.test(f));
  assert.ok(uninstaller, 'an uninstaller was installed');
  assert.ok(existsSync(path.join(dir, 'resources', 'app.asar')), 'the app is packaged as app.asar');
  console.log('Installed. Running the smoke test against it ...\n');

  const smoke = await run(process.execPath, [path.join(here, 'smoke.mjs')], { env: { ...process.env, APITEST_EXE: exe }, windowsVerbatimArguments: false });
  if (smoke !== 0) throw new Error(`The smoke test failed against the installed app (exit ${smoke})`);

  console.log('\nUninstalling ...');
  const un = await run(path.join(dir, uninstaller), ['/S', '/currentuser']);
  assert.equal(un, 0, `uninstaller exit code ${un}`);
  // The uninstaller copies itself to a temp folder and finishes there; wait for the files to go.
  for (let i = 0; i < 60 && existsSync(exe); i++) await new Promise((r) => setTimeout(r, 500));
  assert.ok(!existsSync(exe), 'apitest.exe was removed');
  console.log('\nInstaller test passed.');
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
}
process.exit(failed ? 1 : 0);
