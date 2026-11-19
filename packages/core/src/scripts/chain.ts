import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { foldersOf } from '../collection.js';
import type { Collection, RequestDef, ScriptSet, ScriptSource } from '../types.js';

/** One script to run, with a label for logs and errors. */
export interface ScriptStep {
  source: string;
  code: string;
}

/**
 * The scripts around one request, in run order:
 * pre  = collection, outer folder ... inner folder, request
 * post = request, inner folder ... outer folder, collection
 */
export interface ScriptChain {
  pre: ScriptStep[];
  post: ScriptStep[];
}

export const emptyChain = (): ScriptChain => ({ pre: [], post: [] });

/** Loads a script's code. `file:` paths are relative to the collection root and must stay inside it. */
async function load(src: ScriptSource, root: string | undefined): Promise<string> {
  if (typeof src === 'string') return src;
  const rel = src.file.replace(/\\/g, '/');
  const base = path.resolve(root ?? process.cwd());
  const full = path.resolve(base, ...rel.split('/').filter(Boolean));
  if (full !== base && !full.startsWith(base + path.sep)) return `throw new Error(${JSON.stringify(`Script file is outside the collection: ${rel}`)});`;
  if (!existsSync(full)) return `throw new Error(${JSON.stringify(`Script file not found: ${rel}`)});`;
  return readFile(full, 'utf8');
}


/**
 * The script chain for a request. `requestPath` is its path in the collection;
 * an unsaved request (no path) gets the collection's scripts and its own.
 */
export async function scriptChainFor(
  collection: Pick<Collection, 'root' | 'items' | 'scripts'> | undefined,
  requestPath: string | undefined,
  def: Pick<RequestDef, 'scripts'>,
): Promise<ScriptChain> {
  const levels: { source: string; scripts?: ScriptSet }[] = [];
  if (collection) levels.push({ source: 'collection', scripts: collection.scripts });
  if (collection && requestPath) for (const f of foldersOf(collection.items, requestPath)) levels.push({ source: `folder ${f.name}`, scripts: f.scripts });
  levels.push({ source: 'request', scripts: def.scripts });

  const chain = emptyChain();
  for (const l of levels) if (l.scripts?.pre !== undefined) chain.pre.push({ source: l.source, code: await load(l.scripts.pre, collection?.root) });
  for (const l of [...levels].reverse()) if (l.scripts?.post !== undefined) chain.post.push({ source: l.source, code: await load(l.scripts.post, collection?.root) });
  return chain;
}
