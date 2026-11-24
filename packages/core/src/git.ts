import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { loadCollection } from './collection.js';
import { LOCAL_DIR } from './local-state.js';
import { CONFLICT_MESSAGE, type CollectionItem, type GitFile, type GitFileState, type GitStatus, type SharedCheck, type SharedCheckProblem, type Variable } from './types.js';

/*
 * Git support (M9). Read-only: only rev-parse, status, ls-files and
 * check-ignore run, through the git on the PATH. Committing, pulling and
 * merging stay in the person's own git tool.
 */

class GitMissing extends Error {}

function git(cwd: string, args: string[], okCodes: number[] = [0]): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      // No optional locks: a status in the background must never block the person's own git commands.
      { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new GitMissing('git is not installed (or not on the PATH)'));
        const code = err ? Number((err as { code?: unknown }).code ?? 1) : 0;
        if (!okCodes.includes(code)) return reject(new Error(String(stderr || err?.message).trim()));
        resolve({ code, out: stdout });
      },
    );
  });
}

const slash = (p: string) => p.split(path.sep).join('/');

/** The repository top and where the collection is inside it ('' at the top), or undefined outside a repository. */
async function locate(root: string): Promise<{ top: string; prefix: string; gitDir: string } | undefined> {
  let out: string;
  try {
    out = (await git(root, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])).out;
  } catch (err) {
    if (err instanceof GitMissing) throw err;
    return undefined; // not a repository
  }
  const [top, gitDir] = out.split(/\r?\n/);
  // Compare real paths: drive letter case, symlinks and 8.3 names differ otherwise on Windows.
  const [realTop, realRoot] = await Promise.all([realpath(top), realpath(root)]);
  const rel = slash(path.relative(realTop, realRoot));
  if (rel.startsWith('..')) return undefined;
  return { top: realTop, prefix: rel, gitDir: path.resolve(gitDir) };
}

/** Porcelain codes to a state. */
function stateOf(x: string, y: string): GitFileState {
  const xy = x + y;
  if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(xy)) return 'conflict';
  if (xy === '??' || x === 'A' || (x === ' ' && y === 'A')) return 'new';
  if (x === 'R' || y === 'R' || x === 'C') return 'renamed';
  if (x === 'D' || y === 'D') return 'deleted';
  return 'modified';
}

/**
 * Where the collection at `root` stands in git: branch, ahead/behind, and its
 * changed files (relative to the collection; .apitest/ left out).
 */
export async function gitStatus(root: string): Promise<GitStatus> {
  let where: Awaited<ReturnType<typeof locate>>;
  try {
    where = await locate(root);
  } catch (err) {
    return { repo: false, reason: err instanceof GitMissing ? 'git-missing' : 'error', message: (err as Error).message };
  }
  if (!where) return { repo: false, reason: 'not-a-repo' };
  let out: string;
  try {
    out = (await git(root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', '--', '.'])).out;
  } catch (err) {
    return { repo: false, reason: 'error', message: (err as Error).message };
  }
  const parts = out.split('\0');
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const files: GitFile[] = [];
  const inCollection = (repoPath: string): string | undefined => {
    const rel = where!.prefix ? (repoPath.startsWith(`${where!.prefix}/`) ? repoPath.slice(where!.prefix.length + 1) : undefined) : repoPath;
    if (!rel || rel === LOCAL_DIR || rel.startsWith(`${LOCAL_DIR}/`)) return undefined;
    return rel;
  };
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    if (entry.startsWith('## ')) {
      // "## main...origin/main [ahead 1, behind 2]", "## No commits yet on main", "## HEAD (no branch)"
      const head = entry.slice(3);
      const m = /^(?:No commits yet on |Initial commit on )?(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(head);
      if (m && !head.startsWith('HEAD (no branch)')) {
        branch = m[1];
        upstream = m[2];
        ahead = Number(/ahead (\d+)/.exec(m[3] ?? '')?.[1] ?? 0);
        behind = Number(/behind (\d+)/.exec(m[3] ?? '')?.[1] ?? 0);
      }
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    const p = entry.slice(3);
    let from: string | undefined;
    // Renames and copies are followed by the old path.
    if (x === 'R' || x === 'C') from = parts[++i];
    const rel = inCollection(p);
    if (!rel) continue;
    const state = stateOf(x, y);
    const fromRel = from ? inCollection(from) : undefined;
    files.push({ path: rel, state, ...(fromRel ? { from: fromRel } : {}), staged: x !== ' ' && x !== '?' });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { repo: true, branch, upstream, ahead, behind, files, gitDir: where.gitDir };
}

// ---------- commit check ----------

const SKIP = /(^|\/)(\.git|node_modules)(\/|$)|^reports(\/|$)/;
const MAX_FILE = 5 * 1024 * 1024;

/** Files of the collection outside a repository: everything but .apitest/, .git, node_modules and reports. */
async function walk(root: string, dir = ''): Promise<string[]> {
  const out: string[] = [];
  for (const ent of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${ent.name}` : ent.name;
    if (rel === LOCAL_DIR || SKIP.test(rel)) continue;
    if (ent.isDirectory()) out.push(...(await walk(root, rel)));
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Secret {
  value: string;
  /** What it is, for the message (never the value). */
  label: string;
  /** The variable, to suggest {{key}} instead. */
  key?: string;
}

/**
 * Commit check (M9): nothing local is, or is about to be, shared through git.
 *  - .apitest/ (local values, secrets, tokens, cookies) is ignored, and none of it is tracked or staged
 *  - no secret value appears in a file git would commit: secret local values (environments, the
 *    collection, folders), OAuth tokens, and secret values still written in shared files (old format)
 * Problems name the file and the variable, never the value. Works outside a repository too
 * (then every file of the collection counts).
 */
export async function checkShared(root: string): Promise<SharedCheck> {
  const problems: SharedCheckProblem[] = [];
  let where: Awaited<ReturnType<typeof locate>>;
  try {
    where = await locate(root);
  } catch {
    where = undefined; // no git: check the files anyway
  }

  let files: string[];
  if (where) {
    files = (await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'])).out
      .split('\0')
      .filter(Boolean)
      .filter((f) => !SKIP.test(f));
    const tracked = (await git(root, ['ls-files', '-z', '--cached', '--', LOCAL_DIR])).out.split('\0').filter(Boolean);
    for (const f of tracked) {
      problems.push({ kind: 'local-tracked', path: f, message: `${f} is in git: it is this computer's own data. Remove it from git (git rm --cached) and commit that.` });
    }
    const localDir = path.join(root, LOCAL_DIR);
    if (existsSync(localDir)) {
      // 0: ignored, 1: not ignored.
      const r = await git(root, ['check-ignore', '-q', `${LOCAL_DIR}/local.yaml`], [0, 1]);
      if (r.code === 1) {
        problems.push({ kind: 'local-not-ignored', path: LOCAL_DIR, message: `${LOCAL_DIR}/ is not ignored by git. It needs its own .gitignore (the app writes one); check that nothing un-ignores it.` });
      }
    }
    files = files.filter((f) => f !== LOCAL_DIR && !f.startsWith(`${LOCAL_DIR}/`));
  } else {
    files = await walk(root);
  }

  // Every secret value known on this computer.
  const secrets: Secret[] = [];
  const col = await loadCollection(root);
  const local = col.local;
  // A half-merged file must not be committed.
  for (const e of col.errors) if (e.message === CONFLICT_MESSAGE) problems.push({ kind: 'conflict', path: e.path, message: `${e.path}: ${CONFLICT_MESSAGE}` });
  const addVars = (vars: Variable[], localValues: Record<string, string> | undefined, where: string, file: string) => {
    for (const v of vars) {
      if (!v.secret) continue;
      if (v.value) {
        // Old format (or typed in by hand): the value is in the shared file itself.
        problems.push({
          kind: 'secret-in-shared-variable',
          path: file,
          message: `${v.key} (${where}) is a secret, but its value is written in ${file}. Open and save it in the app: that moves the value to this computer only.`,
        });
        secrets.push({ value: v.value, label: `${v.key} (${where})`, key: v.key });
      }
      const lv = localValues?.[v.key];
      if (lv) secrets.push({ value: lv, label: `${v.key} (${where})`, key: v.key });
    }
  };
  addVars(col.variables, local?.collection, 'collection variable', 'collection.yaml');
  for (const env of col.environments) addVars(env.variables, local?.environments[env.id], `environment ${env.name}`, env.path ?? `environments/${env.name}.yaml`);
  const walkFolders = (items: CollectionItem[]) => {
    for (const it of items) {
      if (it.kind !== 'folder') continue;
      if (it.variables?.length) addVars(it.variables, local?.folders?.[it.id], `folder ${it.path}`, `${it.path}/folder.yaml`);
      walkFolders(it.items);
    }
  };
  walkFolders(col.items);
  // OAuth tokens the app keeps (.apitest/tokens.json).
  try {
    const tokens = JSON.parse(await readFile(path.join(root, LOCAL_DIR, 'tokens.json'), 'utf8')) as Record<string, { accessToken?: string; refreshToken?: string }>;
    for (const t of Object.values(tokens ?? {})) {
      if (t?.accessToken) secrets.push({ value: t.accessToken, label: 'an OAuth 2.0 access token' });
      if (t?.refreshToken) secrets.push({ value: t.refreshToken, label: 'an OAuth 2.0 refresh token' });
    }
  } catch {
    // no tokens
  }

  // Whole values only (so a secret "abc" doesn't match "abcdef"); very short values are skipped (too many false alarms).
  const patterns = [...new Map(secrets.filter((s) => s.value.length >= 4).map((s) => [s.value, s])).values()].map((s) => ({
    ...s,
    // Not as a YAML key ("secret: true" when the value happens to be "secret").
    re: new RegExp(`(?<![A-Za-z0-9_])${escapeRe(s.value)}(?![A-Za-z0-9_])(?![ \\t]*:)`),
  }));
  const reported = new Set(problems.map((p) => `${p.path}|${p.message}`));
  let checked = 0;
  for (const f of files) {
    let text: string;
    try {
      const buf = await readFile(path.join(root, ...f.split('/')));
      if (buf.length > MAX_FILE || buf.includes(0)) continue; // binary or huge: not a place secrets are typed into
      text = buf.toString('utf8');
    } catch {
      continue; // deleted meanwhile
    }
    checked++;
    for (const s of patterns) {
      if (!s.re.test(text)) continue;
      // An old-format secret is reported once, as such, for its own file.
      if ([...reported].some((r) => r.startsWith(`${f}|`) && r.includes(s.label))) continue;
      const message = `${f} contains the value of ${s.label}. ${s.key ? `Use {{${s.key}}} there instead, or remove it` : 'Remove it'} before committing.`;
      problems.push({ kind: 'secret-in-file', path: f, message });
      reported.add(`${f}|${message}`);
    }
  }
  return { ok: problems.length === 0, files: checked, problems };
}
