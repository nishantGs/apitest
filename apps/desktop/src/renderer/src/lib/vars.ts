import { createContext, useContext } from 'react';
import { DYNAMIC_VARIABLES, type Collection, type CollectionItem, type FolderItem, type Variable } from '@apitest/core';

/** Where a variable's value comes from, as shown on hover: session, environment, folder <name>, collection, global (+ " (local)"). */
export type VarSource = string;

export interface VarInfo {
  name: string;
  value: string;
  source: VarSource;
  secret: boolean;
}

/** Everything a {{variable}} can resolve to right now, highest priority first. */
export interface VarLookup {
  get(name: string): VarInfo | undefined;
  all(): VarInfo[];
}

interface Input {
  collection: Collection | null;
  envId?: string;
  globals: Variable[];
  /** Values extracted by sends in this session. */
  session: Record<string, unknown>;
  /** The open request or folder: the variables of the folders around it apply. */
  path?: string;
}

/** Folders around a request or folder (itself included), outermost first. Mirrors core's foldersOf. */
export function foldersOf(items: CollectionItem[], itemPath: string): FolderItem[] {
  const out: FolderItem[] = [];
  const parts = itemPath.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join('/');
    const folder = items.find((it): it is FolderItem => it.kind === 'folder' && it.path === p);
    if (!folder) break;
    out.push(folder);
    items = folder.items;
  }
  return out;
}

/**
 * Mirrors core's buildScope for display: session > environment > folders (inner first) > collection > global,
 * local value over shared value, disabled variables ignored. (Data rows and --var
 * overrides only exist in runs and the CLI.)
 */
export function buildVarLookup({ collection, envId, globals, session, path }: Input): VarLookup {
  const map = new Map<string, VarInfo>();
  const add = (info: VarInfo) => {
    if (!map.has(info.name)) map.set(info.name, info);
  };

  for (const [name, v] of Object.entries(session)) {
    add({ name, value: typeof v === 'string' ? v : JSON.stringify(v), source: 'session', secret: false });
  }

  const addLayer = (vars: Variable[], local: Record<string, string>, shared: VarSource, localSource: VarSource) => {
    const disabled = new Set(vars.filter((v) => v.enabled === false).map((v) => v.key));
    const secret = new Set(vars.filter((v) => v.secret).map((v) => v.key));
    // Local values win over shared ones, so add them first.
    for (const [name, value] of Object.entries(local)) {
      if (!disabled.has(name)) add({ name, value, source: localSource, secret: secret.has(name) });
    }
    for (const v of vars) {
      if (v.enabled !== false && v.value !== undefined) add({ name: v.key, value: v.value, source: shared, secret: !!v.secret });
    }
  };

  const env = collection?.environments.find((e) => e.id === envId);
  if (env && collection) addLayer(env.variables, collection.local.environments[env.id] ?? {}, 'environment', 'environment (local)');
  if (collection && path) {
    for (const f of foldersOf(collection.items, path).reverse()) {
      addLayer(f.variables ?? [], collection.local.folders?.[f.id] ?? {}, `folder ${f.name}`, `folder ${f.name} (local)`);
    }
  }
  if (collection) addLayer(collection.variables, collection.local.collection, 'collection', 'collection (local)');
  addLayer(globals, {}, 'global', 'global');

  const list = [...map.values()];
  return { get: (name) => map.get(name), all: () => list };
}

export const emptyLookup: VarLookup = { get: () => undefined, all: () => [] };

export const VariablesContext = createContext<VarLookup>(emptyLookup);
export const useVariables = () => useContext(VariablesContext);

/** Dynamic variables ({{$uuid}}, {{$date:...}}, {{$env.X}}) are always available. */
export function isDynamic(name: string): boolean {
  if (name.startsWith('$env.') || name.startsWith('$date:')) return true;
  return name === '$guid' || DYNAMIC_VARIABLES.some((d) => d.name === name);
}

export function describeDynamic(name: string): string {
  if (name.startsWith('$env.')) return `OS environment variable ${name.slice(5)}`;
  if (name.startsWith('$date:')) return `Today as ${name.slice(6)}`;
  if (name === '$guid') return 'A random UUID';
  return DYNAMIC_VARIABLES.find((d) => d.name === name)?.description ?? 'Built-in variable';
}

export const MASK = '••••••';
