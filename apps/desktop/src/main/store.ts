import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { maskSecrets, type RequestResult } from '@apitest/core';
import type { HistoryEntry, Settings } from '../shared/ipc.js';

/*
 * App data in the user-data folder (never in a collection):
 *   settings.json          last collection, globals
 *   history.json           the history index: the last 500 sends, without bodies
 *   history/<id>.body      each send's response body (masked text, or the exact bytes
 *                          of a binary body), up to 5 MB
 * Keeping bodies out of the index keeps the History panel fast with 500 entries.
 */

export const HISTORY_LIMIT = 500;
/** Response bodies over this are truncated in history. */
export const HISTORY_MAX_BODY = 5 * 1024 * 1024;

const file = (name: string) => path.join(app.getPath('userData'), name);
const bodyFile = (id: string) => path.join(app.getPath('userData'), 'history', `${id.replace(/[^\w-]/g, '')}.body`);

async function readJson<T>(name: string, fallback: T): Promise<T> {
  try {
    if (!existsSync(file(name))) return fallback;
    return JSON.parse(await readFile(file(name), 'utf8')) as T;
  } catch {
    return fallback;
  }
}

let tmpCounter = 0;

/** Write to a temp file first so a crash never leaves half a JSON file behind. */
async function writeJson(name: string, data: unknown): Promise<void> {
  await mkdir(app.getPath('userData'), { recursive: true });
  // A unique temp name: two writes can overlap (for example two quick collection loads).
  const tmp = file(`${name}.${process.pid}.${++tmpCounter}.tmp`);
  await writeFile(tmp, JSON.stringify(data), 'utf8');
  await rename(tmp, file(name));
}

export const getSettings = () => readJson<Settings>('settings.json', {});

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const current = await getSettings();
  const next = { ...current, ...patch };
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  await writeJson('settings.json', next);
}

// ---------- history ----------

/** The index: entries without response bodies. */
export const listHistory = () => readJson<HistoryEntry[]>('history.json', []);

// Serialize history writes so two quick sends can't drop each other's entry.
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn);
  queue = next.catch(() => undefined);
  return next;
}

export const clearHistory = () =>
  serialized(async () => {
    await writeJson('history.json', []);
    await rm(path.join(app.getPath('userData'), 'history'), { recursive: true, force: true });
  });

const escapeAll = (secrets: string[]) => secrets.map((s) => JSON.stringify(s).slice(1, -1));

/**
 * Records a send. Secrets are masked everywhere (request, URL, headers, text body).
 * `raw` is the body as received: binary bodies are stored from it byte for byte.
 */
export function addHistory(entry: HistoryEntry, secrets: string[], raw?: Uint8Array): Promise<void> {
  return serialized(async () => {
    const result: RequestResult = structuredClone(entry.result);
    const res = result.response;
    let body: Uint8Array | undefined;
    if (res) {
      body = res.binary && raw ? raw : Buffer.from(maskSecrets(res.body, secrets), 'utf8');
      res.body = '';
      delete res.json;
    }
    const indexed: HistoryEntry = JSON.parse(maskSecrets(JSON.stringify({ ...entry, result }), escapeAll(secrets)));
    if (body) {
      indexed.bodyStored = true;
      if (body.length > HISTORY_MAX_BODY) {
        body = body.subarray(0, HISTORY_MAX_BODY);
        indexed.truncated = true;
      }
      await mkdir(path.dirname(bodyFile(entry.id)), { recursive: true });
      await writeFile(bodyFile(entry.id), body);
    }

    const list = await listHistory();
    list.unshift(indexed);
    const dropped = list.splice(HISTORY_LIMIT);
    await writeJson('history.json', list);
    for (const d of dropped) await rm(bodyFile(d.id), { force: true });
  });
}

/** A full history entry, with its response body read back (and parsed if it is JSON). */
export async function getHistoryEntry(id: string): Promise<HistoryEntry | undefined> {
  const entry = (await listHistory()).find((e) => e.id === id);
  if (!entry) return undefined;
  const res = entry.result.response;
  if (res && entry.bodyStored && !res.binary && existsSync(bodyFile(id))) {
    res.body = await readFile(bodyFile(id), 'utf8');
    if (entry.truncated) res.body += '\n… (truncated in history at 5 MB)';
    else if (/json/i.test(res.headers['content-type'] ?? '') || /^\s*[[{]/.test(res.body)) {
      try {
        res.json = JSON.parse(res.body);
      } catch {
        // not JSON
      }
    }
  }
  return entry;
}

/** The stored body bytes of a history entry (masked text, or the binary bytes). */
export async function readHistoryBody(id: string): Promise<Uint8Array | undefined> {
  return existsSync(bodyFile(id)) ? new Uint8Array(await readFile(bodyFile(id))) : undefined;
}
