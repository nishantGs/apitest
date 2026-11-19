import { Cookie, CookieJar } from 'tough-cookie';
import type { CookieInfo } from './types.js';

/*
 * Cookies, browser style: stored from Set-Cookie, sent back to matching
 * domains and paths. The app keeps one jar per environment in
 * .apitest/cookies.json (local, never committed); the CLI keeps one per run.
 */

export { CookieJar, type CookieInfo };

/** localhost and IP addresses are allowed: test servers usually run there. */
export const newCookieJar = () => new CookieJar(undefined, { allowSpecialUseDomain: true, looseMode: true, rejectPublicSuffixes: false });

export async function cookieHeaderFor(jar: CookieJar, url: string): Promise<string> {
  return jar.getCookieString(url);
}

/** Stores every Set-Cookie of a response. Invalid cookies are ignored, like a browser does. */
export async function storeSetCookies(jar: CookieJar, url: string, setCookie: string | string[] | undefined): Promise<void> {
  if (!setCookie) return;
  for (const c of Array.isArray(setCookie) ? setCookie : [setCookie]) {
    try {
      await jar.setCookie(c, url, { ignoreError: true });
    } catch {
      // ignore cookies the jar refuses
    }
  }
}

export async function listCookies(jar: CookieJar): Promise<CookieInfo[]> {
  const data = await jar.serialize();
  return (data.cookies ?? [])
    .map((c) => {
      const out: CookieInfo = { domain: String(c.domain ?? ''), path: String(c.path ?? '/'), name: String(c.key ?? ''), value: String(c.value ?? '') };
      if (c.expires && c.expires !== 'Infinity') out.expires = new Date(String(c.expires)).toISOString();
      if (c.httpOnly) out.httpOnly = true;
      if (c.secure) out.secure = true;
      if (c.sameSite && c.sameSite !== 'none') out.sameSite = String(c.sameSite);
      if (c.hostOnly) out.hostOnly = true;
      return out;
    })
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));
}

/** Adds or replaces a cookie (the viewer's editor). */
export async function putCookie(jar: CookieJar, info: CookieInfo): Promise<void> {
  const domain = info.domain.replace(/^\./, '').trim();
  if (!domain || !info.name.trim()) throw new Error('A cookie needs a domain and a name');
  const cookie = new Cookie({
    key: info.name.trim(),
    value: info.value,
    domain,
    path: info.path || '/',
    httpOnly: !!info.httpOnly,
    secure: !!info.secure,
    hostOnly: !!info.hostOnly,
    expires: info.expires ? new Date(info.expires) : 'Infinity',
  });
  await jar.setCookie(cookie, `${info.secure ? 'https' : 'http'}://${domain}${info.path || '/'}`, { ignoreError: false });
}

export async function deleteCookie(jar: CookieJar, domain: string, path: string, name: string): Promise<void> {
  await jar.store.removeCookie(domain.replace(/^\./, ''), path, name);
}

export async function clearCookies(jar: CookieJar): Promise<void> {
  await jar.removeAllCookies();
}

export async function jarToJSON(jar: CookieJar): Promise<unknown> {
  return jar.serialize();
}

export async function jarFromJSON(data: unknown): Promise<CookieJar> {
  if (!data) return newCookieJar();
  try {
    const jar = await CookieJar.deserialize(data as Parameters<typeof CookieJar.deserialize>[0]);
    return jar;
  } catch {
    return newCookieJar();
  }
}
