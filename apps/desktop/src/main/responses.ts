import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureLocalDir, isId, type RequestResult } from '@apitest/core';

/*
 * Responses received in this session, and the last response of each request.
 *
 * - In memory: the most recent responses with their exact body bytes, so "Save
 *   body…" and "Save as example" work byte for byte (the UI only ever gets a
 *   masked copy without the bytes).
 * - On disk: .apitest/cache/responses/<requestId>.json (the masked result, as
 *   shown) and, for binary bodies, <requestId>.body (the bytes). .apitest is
 *   local to this machine and ignored by git.
 */

interface Kept {
  result: RequestResult;
  raw?: Uint8Array;
}

const MAX_KEPT = 30;
const MAX_KEPT_BYTES = 300 * 1024 * 1024;
const kept = new Map<string, Kept>();

export function remember(responseId: string, entry: Kept): void {
  kept.delete(responseId);
  kept.set(responseId, entry);
  // Drop the oldest beyond the count or byte budget.
  let bytes = [...kept.values()].reduce((n, k) => n + (k.raw?.length ?? 0), 0);
  for (const [id, k] of kept) {
    if (kept.size <= MAX_KEPT && bytes <= MAX_KEPT_BYTES) break;
    kept.delete(id);
    bytes -= k.raw?.length ?? 0;
  }
}

export const recall = (responseId: string) => kept.get(responseId);

const cacheDir = (root: string) => path.join(root, '.apitest', 'cache', 'responses');

function cacheFiles(root: string, requestId: string) {
  if (!isId(requestId)) throw new Error('Invalid request id');
  const dir = cacheDir(root);
  return { dir, json: path.join(dir, `${requestId}.json`), body: path.join(dir, `${requestId}.body`) };
}

let tmp = 0;

/** Remembers a request's last response (masked, as shown) and, for binary bodies, its bytes. */
export async function cacheLastResponse(root: string, requestId: string, masked: RequestResult, raw?: Uint8Array): Promise<void> {
  const f = cacheFiles(root, requestId);
  await ensureLocalDir(root); // .apitest/ with its .gitignore
  await mkdir(f.dir, { recursive: true });
  if (masked.response?.binary && raw) await writeFile(f.body, raw);
  else await rm(f.body, { force: true });
  const t = `${f.json}.${process.pid}.${++tmp}.tmp`;
  await writeFile(t, JSON.stringify(masked), 'utf8');
  await rename(t, f.json);
}

export async function readLastResponse(root: string, requestId: string): Promise<RequestResult | null> {
  const f = cacheFiles(root, requestId);
  if (!existsSync(f.json)) return null;
  try {
    return JSON.parse(await readFile(f.json, 'utf8')) as RequestResult;
  } catch {
    return null;
  }
}

/** The cached last response's body bytes: the binary file, or the (masked) text. */
export async function readCachedBody(root: string, requestId: string): Promise<{ bytes: Uint8Array; result: RequestResult } | null> {
  const result = await readLastResponse(root, requestId);
  const res = result?.response;
  if (!result || !res) return null;
  const f = cacheFiles(root, requestId);
  if (res.binary) return existsSync(f.body) ? { bytes: new Uint8Array(await readFile(f.body)), result } : null;
  return { bytes: Buffer.from(res.body, 'utf8'), result };
}
