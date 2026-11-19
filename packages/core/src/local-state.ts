import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { LocalState, LocalStatePatch } from './types.js';

export type { LocalStatePatch } from './types.js';

/*
 * .apitest/ holds what belongs to this machine only: local variable values,
 * secrets, the selected environment (and later caches and tokens).
 * It carries its own .gitignore, so it stays out of git without anyone
 * having to edit the project's .gitignore.
 */

export const LOCAL_DIR = '.apitest';
export const LOCAL_FILE = 'local.yaml';

export const emptyLocalState = (): LocalState => ({ environments: {}, collection: {} });

export const localStatePath = (root: string) => path.join(root, LOCAL_DIR, LOCAL_FILE);

function strMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (val != null) out[k] = typeof val === 'string' ? val : String(val);
  return out;
}

export async function readLocalState(root: string): Promise<LocalState> {
  const file = localStatePath(root);
  if (!existsSync(file)) return emptyLocalState();
  const raw = (YAML.parse(await readFile(file, 'utf8')) ?? {}) as Record<string, unknown>;
  const envs: LocalState['environments'] = {};
  if (raw.environments && typeof raw.environments === 'object') {
    for (const [id, vals] of Object.entries(raw.environments as Record<string, unknown>)) envs[id] = strMap(vals);
  }
  const state: LocalState = { environments: envs, collection: strMap(raw.collection) };
  if (raw.folders && typeof raw.folders === 'object') {
    const folders: Record<string, Record<string, string>> = {};
    for (const [id, vals] of Object.entries(raw.folders as Record<string, unknown>)) folders[id] = strMap(vals);
    state.folders = folders;
  }
  if (typeof raw.activeEnvironment === 'string') state.activeEnvironment = raw.activeEnvironment;
  return state;
}

let tmpCounter = 0;

/**
 * Creates `.apitest/` with its `.gitignore` and returns its path. Everything
 * written there (local values, cookies, tokens, cached responses) must go
 * through this first, so nothing in it can be committed by accident.
 */
export async function ensureLocalDir(root: string): Promise<string> {
  const dir = path.join(root, LOCAL_DIR);
  await mkdir(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!existsSync(ignore)) await writeFile(ignore, '# Local to this machine: never commit.\n*\n', 'utf8');
  return dir;
}

export async function writeLocalState(root: string, state: LocalState): Promise<void> {
  await ensureLocalDir(root);

  const out: Record<string, unknown> = {};
  const envs = Object.fromEntries(Object.entries(state.environments).filter(([, v]) => Object.keys(v).length));
  if (Object.keys(envs).length) out.environments = envs;
  if (Object.keys(state.collection).length) out.collection = state.collection;
  const folders = Object.fromEntries(Object.entries(state.folders ?? {}).filter(([, v]) => Object.keys(v).length));
  if (Object.keys(folders).length) out.folders = folders;
  if (state.activeEnvironment) out.activeEnvironment = state.activeEnvironment;

  // Write then rename, so a crash never leaves a half-written file (and lost secrets).
  const file = localStatePath(root);
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
  await writeFile(tmp, Object.keys(out).length ? YAML.stringify(out) : '{}\n', 'utf8');
  await rename(tmp, file);
}

/** Merges a patch into the local state (see LocalStatePatch). */

export function applyLocalPatch(state: LocalState, patch: LocalStatePatch): LocalState {
  const next: LocalState = {
    environments: Object.fromEntries(Object.entries(state.environments).map(([k, v]) => [k, { ...v }])),
    collection: { ...state.collection },
    activeEnvironment: state.activeEnvironment,
  };
  const folders: Record<string, Record<string, string>> = Object.fromEntries(Object.entries(state.folders ?? {}).map(([k, v]) => [k, { ...v }]));
  const merge = (into: Record<string, Record<string, string>>, by: LocalStatePatch['environments']) => {
    for (const [id, vals] of Object.entries(by ?? {})) {
      if (vals === null) {
        delete into[id];
        continue;
      }
      const target = (into[id] ??= {});
      for (const [k, v] of Object.entries(vals)) {
        if (v === null) delete target[k];
        else target[k] = v;
      }
    }
  };
  merge(next.environments, patch.environments);
  merge(folders, patch.folders);
  if (Object.keys(folders).length) next.folders = folders;
  for (const [k, v] of Object.entries(patch.collection ?? {})) {
    if (v === null) delete next.collection[k];
    else next.collection[k] = v;
  }
  if (patch.activeEnvironment !== undefined) next.activeEnvironment = patch.activeEnvironment ?? undefined;
  return next;
}
