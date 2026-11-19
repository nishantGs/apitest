import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { slugify } from './collection.js';
import type { RequestResult } from './types.js';

/*
 * Helpers for response bodies as files: which bodies are binary, which file
 * extension a content type gets, and the file name to save a body under.
 */

const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|x-yaml|x-ndjson|problem\+json|problem\+xml)|application\/[\w.+-]+\+(json|xml)|image\/svg\+xml)/i;
const BINARY_TYPES = /^(image\/|audio\/|video\/|font\/|application\/(pdf|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-rar-compressed|vnd\.|msword|octet-stream|x-protobuf|protobuf|wasm|x-msdownload))/i;

/** Text unless the content type says binary, or the bytes are not valid UTF-8. */
export function isBinaryBody(contentType: string | undefined, bytes: Uint8Array): boolean {
  const ct = (contentType ?? '').split(';')[0].trim();
  if (ct && TEXT_TYPES.test(ct)) return false;
  if (ct && BINARY_TYPES.test(ct) && ct.toLowerCase() !== 'application/octet-stream') return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

const EXTENSIONS: Record<string, string> = {
  'application/json': '.json',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'text/html': '.html',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/css': '.css',
  'application/javascript': '.js',
  'text/javascript': '.js',
  'application/yaml': '.yaml',
  'application/x-yaml': '.yaml',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

/** ".json", ".pdf", ... for a content type; ".json"/".xml" for +json/+xml types; ".bin" or ".txt" otherwise. */
export function extensionFor(contentType: string | undefined, binary = false): string {
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (EXTENSIONS[ct]) return EXTENSIONS[ct];
  if (ct.endsWith('+json')) return '.json';
  if (ct.endsWith('+xml')) return '.xml';
  return binary ? '.bin' : '.txt';
}

const header = (headers: Record<string, string>, name: string) =>
  Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];

/**
 * The file name a server suggests in Content-Disposition (filename*= or filename=),
 * reduced to a safe base name. Undefined if there is none.
 */
export function contentDispositionFilename(headers: Record<string, string>): string | undefined {
  const cd = header(headers, 'content-disposition');
  if (!cd) return undefined;
  let name: string | undefined;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(cd);
  if (star) {
    try {
      name = decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''));
    } catch {
      name = star[2];
    }
  }
  if (!name) {
    const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(cd);
    name = plain ? (plain[2] ?? plain[1]).trim() : undefined;
  }
  if (!name) return undefined;
  // Never let a server pick a path: keep the last segment and drop characters Windows refuses.
  const base = name.split(/[\\/]/).pop()!.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim();
  return base || undefined;
}

/** A file name for a response body: the server's suggestion, else "<request name>.<ext>". */
export function responseFileName(requestName: string, headers: Record<string, string>, binary = false): string {
  return contentDispositionFilename(headers) ?? `${slugify(requestName)}${extensionFor(header(headers, 'content-type'), binary)}`;
}

/** The body bytes exactly as received (falls back to the text body). */
export function responseBytes(result: RequestResult): Uint8Array | undefined {
  const res = result.response;
  if (!res) return undefined;
  return res.raw ?? Buffer.from(res.body, 'utf8');
}

/**
 * Writes a run's response bodies into `dir`, one file per request:
 * "<NN>-<file name>", so names never collide and the run order is kept.
 * Returns the files written.
 */
export async function saveResponseBodies(dir: string, results: RequestResult[]): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const width = Math.max(2, String(results.length).length);
  const written: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const bytes = responseBytes(r);
    if (!r.response || !bytes) continue;
    const file = path.join(dir, `${String(i + 1).padStart(width, '0')}-${responseFileName(r.name, r.response.headers, r.response.binary)}`);
    await writeFile(file, bytes);
    written.push(file);
  }
  return written;
}
