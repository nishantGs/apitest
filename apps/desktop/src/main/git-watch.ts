import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import { gitStatus } from '@apitest/core';

/*
 * M9: notices git work done outside the app (commit, checkout, pull, merge)
 * for the collection in the window, by watching a few files in its .git
 * folder. The file watcher already reloads the collection's own files; this
 * tells the window to refresh its git status. Read-only, like all git support.
 */

/** Files in .git that change on commit, checkout, pull, merge and staging. */
const WATCHED = new Set(['HEAD', 'index', 'FETCH_HEAD', 'ORIG_HEAD', 'MERGE_HEAD']);

let current: { root: string; watcher?: FSWatcher; timer?: NodeJS.Timeout; looking?: boolean } | undefined;

/**
 * Watches the repository of the collection at `root`. Called on every load of the collection in the
 * window: a no-op while it is watched, and it looks again when the folder wasn't in a repository
 * yet (someone ran git init or cloned around it).
 */
export async function watchGit(root: string, onChange: () => void): Promise<void> {
  if (current?.root === root && (current.watcher || current.looking)) return;
  await stopGitWatch();
  const me: NonNullable<typeof current> = { root, looking: true };
  current = me;
  const st = await gitStatus(root);
  me.looking = false;
  if (current !== me || !st.repo) return;
  // The .git folder itself, one level deep: the files above come and go (MERGE_HEAD), so watch the folder.
  // chokidar hands paths with "/" on Windows: compare resolved paths, or the folder itself counts as ignored.
  const dir = path.resolve(st.gitDir);
  me.watcher = watch(dir, { depth: 0, ignoreInitial: true, ignored: (p: string) => path.resolve(p) !== dir && !WATCHED.has(path.basename(p)) });
  me.watcher.on('all', () => {
    clearTimeout(me.timer);
    me.timer = setTimeout(onChange, 300);
  });
}

export async function stopGitWatch(): Promise<void> {
  const c = current;
  current = undefined;
  if (!c) return;
  clearTimeout(c.timer);
  await c.watcher?.close();
}
