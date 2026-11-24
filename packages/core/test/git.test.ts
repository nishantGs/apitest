import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { flattenRequests, loadCollection, saveEnvironment } from '../src/collection.js';
import { CONFLICT_MESSAGE } from '../src/types.js';
import { checkShared, gitStatus } from '../src/git.js';
import { FileStore } from '../src/store/file-store.js';

/*
 * M9: git support. Two real clones of one repository (git on the PATH):
 * edits made in one show up in the other after `git pull` without a
 * restart, conflict markers are reported, and the commit check finds
 * anything local that would be committed.
 */

let hasGit = true;
try {
  execFileSync('git', ['--version']);
} catch {
  hasGit = false;
}

const demoDir = path.resolve(__dirname, '../../../examples/demo-collection');
let tmp: string;
let a: string;
let b: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const until = async (what: string, ok: () => Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
};

beforeAll(async () => {
  if (!hasGit) return;
  tmp = await mkdtemp(path.join(tmpdir(), 'apitest-git-'));
  const origin = path.join(tmp, 'origin.git');
  git(tmp, 'init', '--bare', '-b', 'main', origin);
  a = path.join(tmp, 'a');
  b = path.join(tmp, 'b');
  git(tmp, 'clone', '-q', origin, a);
  // The collection lives in a subfolder of the repository, like most projects keep it.
  await cp(demoDir, path.join(a, 'api-tests'), { recursive: true });
  await writeFile(path.join(a, 'README.md'), 'project\n');
  git(a, 'checkout', '-q', '-b', 'main');
  git(a, 'add', '-A');
  git(a, 'commit', '-q', '-m', 'collection');
  git(a, 'push', '-q', '-u', 'origin', 'main');
  git(tmp, 'clone', '-q', origin, b);
}, 60_000);

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

describe.skipIf(!hasGit)('M9: git status', () => {
  it('a fresh clone is clean, on its branch, even up with its upstream', async () => {
    const st = await gitStatus(path.join(b, 'api-tests'));
    expect(st).toMatchObject({ repo: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, files: [] });
  });

  it('lists changed, new, deleted and renamed files relative to the collection, never .apitest/', async () => {
    const root = path.join(a, 'api-tests');
    const login = path.join(root, '01-login.yaml');
    await writeFile(login, (await readFile(login, 'utf8')).replace('name: Login', 'name: Sign in'));
    await writeFile(path.join(root, 'users', '05-new.yaml'), 'name: New\nmethod: GET\nurl: "{{baseUrl}}/new"\n');
    await rm(path.join(root, 'users', '04-delete-user.yaml'));
    git(a, 'mv', 'api-tests/users/03-list-users.yaml', 'api-tests/users/03-users.yaml');
    await mkdir(path.join(root, '.apitest'), { recursive: true });
    await writeFile(path.join(root, '.apitest', 'local.yaml'), 'collection: {}\n');
    // Outside the collection: not listed.
    await writeFile(path.join(a, 'README.md'), 'changed\n');

    const st = await gitStatus(root);
    if (!st.repo) throw new Error('not a repo');
    expect(st.files.map((f) => [f.path, f.state])).toEqual([
      ['01-login.yaml', 'modified'],
      ['users/03-users.yaml', 'renamed'],
      ['users/04-delete-user.yaml', 'deleted'],
      ['users/05-new.yaml', 'new'],
    ]);
    expect(st.files.find((f) => f.state === 'renamed')).toMatchObject({ from: 'users/03-list-users.yaml', staged: true });
    git(a, 'add', '-A', 'api-tests');
    git(a, 'commit', '-q', '-m', 'edits');
    expect(await gitStatus(root)).toMatchObject({ ahead: 1, behind: 0, files: [] });
    git(a, 'push', '-q');
  });

  it('outside a repository there is no git status', async () => {
    const plain = path.join(tmp, 'plain');
    await cp(demoDir, plain, { recursive: true });
    expect(await gitStatus(plain)).toEqual({ repo: false, reason: 'not-a-repo' });
  });
});

describe.skipIf(!hasGit)('M9: refresh after pull', () => {
  it('the other clone picks up the pulled edits without a restart', async () => {
    const root = path.join(b, 'api-tests');
    const store = new FileStore({ watch: true });
    const before = await store.open(root);
    expect(flattenRequests(before.items).map((r) => r.request.name)).toContain('Login');
    let events = 0;
    store.on('*', () => events++);
    // Give the watcher a moment to be ready.
    await new Promise((r) => setTimeout(r, 300));
    git(b, 'fetch', '-q');
    expect(await gitStatus(root)).toMatchObject({ behind: 1 });
    git(b, 'pull', '-q', '--ff-only');
    await until('the pulled changes', async () => {
      const names = flattenRequests((await store.current()).items).map((r) => r.request.name);
      return names.includes('Sign in') && names.includes('New') && !names.includes('Delete user');
    });
    // The store told its listeners (the app reloads the tree and tabs from these).
    await until('a change event', async () => events > 0);
    expect(await gitStatus(root)).toMatchObject({ behind: 0, files: [] });
    await store.close();
  });
});

describe.skipIf(!hasGit)('M9: merge conflicts', () => {
  it('a file with conflict markers is reported, not skipped or half read', async () => {
    const rootA = path.join(a, 'api-tests');
    const rootB = path.join(b, 'api-tests');
    const edit = async (root: string, name: string) => {
      const f = path.join(root, '01-login.yaml');
      await writeFile(f, (await readFile(f, 'utf8')).replace('name: Sign in', `name: ${name}`));
    };
    await edit(rootA, 'Sign in (A)');
    git(a, 'commit', '-q', '-am', 'A');
    git(a, 'push', '-q');
    await edit(rootB, 'Sign in (B)');
    git(b, 'commit', '-q', '-am', 'B');
    expect(() => git(b, 'pull', '-q', '--no-rebase')).toThrow();

    const col = await loadCollection(rootB);
    expect(col.errors).toContainEqual({ path: '01-login.yaml', message: CONFLICT_MESSAGE });
    expect(flattenRequests(col.items).map((r) => r.path)).not.toContain('01-login.yaml');
    const st = await gitStatus(rootB);
    if (!st.repo) throw new Error('not a repo');
    expect(st.files).toContainEqual(expect.objectContaining({ path: '01-login.yaml', state: 'conflict' }));
    const check = await checkShared(rootB);
    expect(check.problems).toContainEqual(expect.objectContaining({ kind: 'conflict', path: '01-login.yaml' }));
    git(b, 'merge', '--abort');
  });
});

describe.skipIf(!hasGit)('M9: commit check', () => {
  const fresh = async (name: string) => {
    const dir = path.join(tmp, name);
    await mkdir(dir);
    git(dir, 'init', '-q', '-b', 'main');
    const root = path.join(dir, 'col');
    await cp(demoDir, root, { recursive: true });
    // Save the environment the new way: the secret value moves to .apitest/local.yaml.
    const col = await loadCollection(root);
    await saveEnvironment(root, col.environments[0]);
    return root;
  };

  it('a clean collection passes', async () => {
    const root = await fresh('clean');
    expect(await readFile(path.join(root, 'environments', 'local.yaml'), 'utf8')).not.toContain('password: secret');
    const res = await checkShared(root);
    expect(res).toMatchObject({ ok: true, problems: [] });
    expect(res.files).toBeGreaterThan(3);
  });

  it('finds a secret value pasted into a request, naming the variable but never the value', async () => {
    const root = await fresh('leak');
    const f = path.join(root, '01-login.yaml');
    await writeFile(f, (await readFile(f, 'utf8')).replace('{{password}}', 'secret'));
    const res = await checkShared(root);
    expect(res.ok).toBe(false);
    expect(res.problems).toEqual([
      {
        kind: 'secret-in-file',
        path: '01-login.yaml',
        message: '01-login.yaml contains the value of password (environment local). Use {{password}} there instead, or remove it before committing.',
      },
    ]);
    expect(JSON.stringify(res)).not.toMatch(/"secret"|: secret\b/);
  });

  it('a secret still written in a shared file (old format) is reported', async () => {
    const dir = path.join(tmp, 'old');
    await mkdir(dir);
    git(dir, 'init', '-q', '-b', 'main');
    await cp(demoDir, path.join(dir, 'col'), { recursive: true });
    const res = await checkShared(path.join(dir, 'col'));
    expect(res.problems).toEqual([expect.objectContaining({ kind: 'secret-in-shared-variable', path: 'environments/local.yaml' })]);
  });

  it('.apitest/ in git is reported', async () => {
    const root = await fresh('tracked');
    git(root, 'add', '-f', '.apitest/local.yaml');
    const res = await checkShared(root);
    expect(res.problems).toContainEqual(expect.objectContaining({ kind: 'local-tracked', path: '.apitest/local.yaml' }));
    // Un-ignoring it is reported too.
    git(root, 'rm', '-q', '--cached', '.apitest/local.yaml');
    await writeFile(path.join(root, '.apitest', '.gitignore'), '');
    expect((await checkShared(root)).problems).toContainEqual(expect.objectContaining({ kind: 'local-not-ignored' }));
  });

  it('works outside a repository too', async () => {
    const plain = path.join(tmp, 'plain-check');
    await cp(demoDir, plain, { recursive: true });
    const res = await checkShared(plain);
    expect(res.problems.map((p) => p.kind)).toEqual(['secret-in-shared-variable']);
  });
});
