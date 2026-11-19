import { existsSync, readFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { session } from 'electron';
import {
  ensureLocalDir,
  isId,
  jarFromJSON,
  jarToJSON,
  newCookieJar,
  parsePacResult,
  type CookieJar,
  type NetworkOptions,
  type OAuth2Token,
  type TokenStore,
} from '@apitest/core';
import type { AppNetworkSettings } from '../shared/ipc.js';

export const defaultNetworkSettings = (): AppNetworkSettings => ({
  proxyMode: 'system',
  proxyUrl: '',
  noProxy: 'localhost, 127.0.0.1',
  verifyTls: true,
  caFiles: [],
  clientCerts: [],
});

function readOrThrow(file: string, what: string): Buffer {
  if (!existsSync(file)) throw new Error(`${what} not found: ${file}. Check Settings → Network.`);
  return readFileSync(file);
}

/** NetworkOptions for the engine from the app's settings (files are read here). */
export function networkOptions(s: AppNetworkSettings = defaultNetworkSettings()): NetworkOptions {
  const out: NetworkOptions = {
    verifyTls: s.verifyTls !== false,
    noProxy: (s.noProxy ?? '').split(',').map((x) => x.trim()).filter(Boolean),
  };
  if (s.proxyMode === 'custom' && s.proxyUrl?.trim()) out.proxy = s.proxyUrl.trim();
  if (s.proxyMode === 'system') {
    // Chromium knows the system proxy (including PAC scripts); ask it per URL.
    out.resolveProxy = async (url) => parsePacResult(await session.defaultSession.resolveProxy(url));
  }
  if (s.caFiles?.length) out.ca = s.caFiles.map((f) => readOrThrow(f, 'CA certificate').toString('utf8'));
  if (s.clientCerts?.length) {
    out.clientCertificates = s.clientCerts
      .filter((c) => c.host.trim() && c.certFile.trim())
      .map((c) =>
        /\.(pfx|p12)$/i.test(c.certFile)
          ? { host: c.host.trim(), pfx: readOrThrow(c.certFile, 'Client certificate'), passphrase: c.passphrase || undefined }
          : {
              host: c.host.trim(),
              cert: readOrThrow(c.certFile, 'Client certificate').toString('utf8'),
              key: c.keyFile ? readOrThrow(c.keyFile, 'Client certificate key').toString('utf8') : undefined,
              passphrase: c.passphrase || undefined,
            },
      );
  }
  return out;
}

// ---------- local files in .apitest/ (this machine only, ignored by git) ----------

let tmp = 0;
async function writeLocalJson(root: string, name: string, data: unknown): Promise<void> {
  const file = path.join(await ensureLocalDir(root), name); // with its .gitignore
  const t = `${file}.${process.pid}.${++tmp}.tmp`;
  await writeFile(t, JSON.stringify(data), 'utf8');
  await rename(t, file);
}

async function readLocalJson<T>(root: string, name: string, fallback: T): Promise<T> {
  const file = path.join(root, '.apitest', name);
  try {
    return existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Cookie jars per collection and environment, saved in .apitest/cookies.json. */
const jars = new Map<string, Promise<CookieJar>>();
const envKey = (envId?: string) => (envId && isId(envId) ? envId : 'no-environment');

export function cookieJar(root: string, envId?: string): Promise<CookieJar> {
  const key = `${root}|${envKey(envId)}`;
  let jar = jars.get(key);
  if (!jar) {
    jar = readLocalJson<Record<string, unknown>>(root, 'cookies.json', {}).then((all) => jarFromJSON(all[envKey(envId)]));
    jars.set(key, jar);
  }
  return jar;
}

// Saves are queued so two quick sends can't overwrite each other.
let saving: Promise<unknown> = Promise.resolve();
export function saveCookieJar(root: string, envId?: string): Promise<void> {
  const next = saving.then(async () => {
    const all = await readLocalJson<Record<string, unknown>>(root, 'cookies.json', {});
    all[envKey(envId)] = await jarToJSON(await cookieJar(root, envId));
    await writeLocalJson(root, 'cookies.json', all);
  });
  saving = next.catch(() => undefined);
  return next;
}

export async function resetCookieJar(root: string, envId?: string): Promise<CookieJar> {
  const jar = newCookieJar();
  jars.set(`${root}|${envKey(envId)}`, Promise.resolve(jar));
  await saveCookieJar(root, envId);
  return jar;
}

/** OAuth2 tokens per collection, in .apitest/tokens.json. */
export class FileTokenStore implements TokenStore {
  private cache?: Record<string, OAuth2Token>;
  constructor(private root: string) {}
  private async all() {
    return (this.cache ??= await readLocalJson<Record<string, OAuth2Token>>(this.root, 'tokens.json', {}));
  }
  async get(key: string) {
    return (await this.all())[key];
  }
  async set(key: string, token: OAuth2Token | undefined) {
    const all = await this.all();
    if (token) all[key] = token;
    else delete all[key];
    await writeLocalJson(this.root, 'tokens.json', all);
  }
}

const tokenStores = new Map<string, FileTokenStore>();
export const tokenStore = (root: string) => {
  let s = tokenStores.get(root);
  if (!s) tokenStores.set(root, (s = new FileTokenStore(root)));
  return s;
};
