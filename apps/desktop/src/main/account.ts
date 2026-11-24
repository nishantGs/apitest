import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app, safeStorage, shell } from 'electron';
import { SyncClient, SyncError, invitationToken, type SyncUser } from '@apitest/core';
import type { AccountInfo, ServerSignInOptions } from '../shared/ipc.js';

/*
 * The sync-server account (M11a), in the main process only.
 *
 *   <userData>/account.json   { server, user, token }  (token encrypted with
 *                              safeStorage: DPAPI on Windows, Keychain on macOS)
 *
 * The session token never reaches the renderer: the UI gets AccountInfo
 * (server, who is signed in, what sign-in options the server has).
 * "Sign in with Google" opens the system browser at the provider and polls
 * the server for the result (SyncClient.signInWithProvider), so nothing on
 * this machine listens for the redirect.
 */

interface StoredAccount {
  server?: string;
  user?: SyncUser;
  /** safeStorage-encrypted (base64) when `encrypted`, else plain (Linux without a keyring). */
  token?: string;
  encrypted?: boolean;
}

const file = () => path.join(app.getPath('userData'), 'account.json');

/**
 * The company's server, built into this app (M11c): MAIN_VITE_APITEST_SERVER
 * when the installer is built (electron-vite puts it in import.meta.env), or
 * APITEST_SERVER at run time. With it, people only see "Sign in"; the
 * Account dialog can still switch to another server.
 */
export function defaultServer(): string | undefined {
  const built = (import.meta as { env?: Record<string, string | undefined> }).env?.MAIN_VITE_APITEST_SERVER;
  const raw = process.env.APITEST_SERVER || built;
  if (!raw?.trim()) return undefined;
  try {
    return normalizeServer(raw);
  } catch {
    return undefined;
  }
}

let cached: StoredAccount | undefined;
let signIn: AbortController | undefined;
/** Sign-in options per server, so the dialog doesn't refetch them each time. */
const optionsCache = new Map<string, ServerSignInOptions>();

async function load(): Promise<StoredAccount> {
  if (cached) return cached;
  try {
    cached = existsSync(file()) ? (JSON.parse(await readFile(file(), 'utf8')) as StoredAccount) : {};
  } catch {
    cached = {};
  }
  // No server chosen yet: the built-in one.
  if (!cached.server) {
    const d = defaultServer();
    if (d) cached = { ...cached, server: d };
  }
  return cached;
}

let tmpCounter = 0;
async function save(next: StoredAccount): Promise<void> {
  cached = next;
  await mkdir(app.getPath('userData'), { recursive: true });
  const tmp = `${file()}.${process.pid}.${++tmpCounter}.tmp`;
  await writeFile(tmp, JSON.stringify(next), 'utf8');
  await rename(tmp, file());
}

function seal(token: string): Pick<StoredAccount, 'token' | 'encrypted'> {
  if (safeStorage.isEncryptionAvailable()) return { token: safeStorage.encryptString(token).toString('base64'), encrypted: true };
  return { token, encrypted: false };
}

function unseal(a: StoredAccount): string | undefined {
  if (!a.token) return undefined;
  if (!a.encrypted) return a.token;
  try {
    return safeStorage.decryptString(Buffer.from(a.token, 'base64'));
  } catch {
    // Encrypted by another Windows user or machine (copied profile): sign in again.
    return undefined;
  }
}

/** "https://apitest.example.com/" or "apitest.example.com" → "https://apitest.example.com". */
export function normalizeServer(input: string): string {
  let s = String(input ?? '').trim();
  if (!s) throw new Error('Enter the server address, e.g. https://apitest.example.com');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`"${input}" is not a server address`);
  }
  if (u.search || u.hash) throw new Error('The server address has no ? or # part');
  return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '');
}

/** A client for the signed-in account. Throws when nobody is signed in. */
export async function accountClient(): Promise<{ client: SyncClient; server: string; user: SyncUser }> {
  const a = await load();
  const token = unseal(a);
  if (!a.server || !a.user || !token) throw new Error('Sign in to a sync server first (Account)');
  return { client: new SyncClient(a.server, token), server: a.server, user: a.user };
}

async function options(server: string, refresh = false): Promise<ServerSignInOptions> {
  if (!refresh && optionsCache.has(server)) return optionsCache.get(server)!;
  const o = await new SyncClient(server).providers();
  optionsCache.set(server, o);
  return o;
}

const message = (err: unknown) =>
  err instanceof SyncError
    ? err.message
    : /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|connect/i.test(String((err as Error)?.message ?? err))
      ? 'Could not reach the server. Check the address and your network.'
      : String((err as Error)?.message ?? err);

/** What the Account dialog shows. Checks the session with the server; offline keeps the last known user. */
export async function getAccount(): Promise<AccountInfo> {
  const a = await load();
  const builtIn = defaultServer();
  if (!a.server) return { signingIn: !!signIn, defaultServer: builtIn };
  const info: AccountInfo = { server: a.server, defaultServer: builtIn, signingIn: !!signIn };
  try {
    info.options = await options(a.server);
  } catch (err) {
    info.error = message(err);
  }
  const token = unseal(a);
  if (!token || !a.user) return info;
  try {
    const { user } = await new SyncClient(a.server, token).me();
    if (JSON.stringify(user) !== JSON.stringify(a.user)) await save({ ...a, user });
    info.user = user;
  } catch (err) {
    if (err instanceof SyncError && err.status === 401) {
      // The session expired or was signed out elsewhere.
      await save({ server: a.server });
      info.error = 'Your session has ended. Sign in again.';
    } else {
      info.user = a.user;
      info.offline = true;
      info.error ??= message(err);
    }
  }
  return info;
}

/** Sets (or changes) the server. Changing it signs out of the old one. */
export async function setServer(input: string): Promise<AccountInfo> {
  const server = normalizeServer(input);
  let opts: ServerSignInOptions;
  try {
    await new SyncClient(server).health();
    opts = await options(server, true);
  } catch (err) {
    throw new Error(message(err));
  }
  const a = await load();
  if (a.server !== server) {
    await signOutQuietly(a);
    await save({ server });
  }
  return { server, defaultServer: defaultServer(), options: opts, signingIn: !!signIn };
}

async function finish(server: string, client: SyncClient, user: SyncUser): Promise<AccountInfo> {
  await save({ server, user, ...seal(client.token!) });
  return { server, defaultServer: defaultServer(), user, options: optionsCache.get(server), signingIn: false };
}

async function serverOrThrow(): Promise<string> {
  const a = await load();
  if (!a.server) throw new Error('Set the server address first');
  return a.server;
}

export async function signInWithPassword(email: string, password: string): Promise<AccountInfo> {
  const server = await serverOrThrow();
  const client = new SyncClient(server);
  try {
    return await finish(server, client, await client.login(String(email ?? ''), String(password ?? '')));
  } catch (err) {
    throw new Error(message(err));
  }
}

export async function register(input: { email: string; password: string; name?: string; invitation?: string }): Promise<AccountInfo> {
  const server = await serverOrThrow();
  const client = new SyncClient(server);
  const inviteToken = input.invitation?.trim() ? invitationToken(input.invitation) : undefined;
  try {
    const user = await client.register({ email: String(input.email ?? ''), password: String(input.password ?? ''), name: input.name || undefined, inviteToken });
    return await finish(server, client, user);
  } catch (err) {
    throw new Error(message(err));
  }
}

/**
 * Sign in with Google (or another provider the server lists): opens the
 * system browser and waits until the person is done there, or cancels.
 */
export async function signInWithProvider(provider: string): Promise<AccountInfo> {
  const server = await serverOrThrow();
  signIn?.abort();
  const ctl = new AbortController();
  signIn = ctl;
  const client = new SyncClient(server);
  try {
    const user = await client.signInWithProvider(
      String(provider),
      async (url) => {
        // Only ever open the provider's https page (or http on a test machine).
        if (!/^https?:\/\//i.test(url)) throw new Error('The server sent an unexpected sign-in address');
        await shell.openExternal(url);
      },
      { signal: ctl.signal },
    );
    return await finish(server, client, user);
  } catch (err) {
    throw new Error(message(err));
  } finally {
    if (signIn === ctl) signIn = undefined;
  }
}

export function cancelSignIn(): void {
  signIn?.abort();
  signIn = undefined;
}

async function signOutQuietly(a: StoredAccount): Promise<void> {
  const token = unseal(a);
  if (a.server && token) await new SyncClient(a.server, token).logout().catch(() => undefined);
}

export async function signOut(): Promise<AccountInfo> {
  const a = await load();
  await signOutQuietly(a);
  await save(a.server ? { server: a.server } : {});
  return getAccount();
}
