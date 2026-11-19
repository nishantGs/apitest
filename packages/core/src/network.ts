import { createHash } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { Agent, ProxyAgent, request, type Dispatcher } from 'undici';
import { cookieHeaderFor, storeSetCookies, type CookieJar } from './cookies.js';

/*
 * How requests reach servers: proxy, TLS checks, client certificates, cookies
 * and redirects. HTTP goes through undici's `request`, never `fetch` (fetch
 * refuses some ports and headers). Redirects are followed here rather than by
 * undici's interceptor so cookies set on a redirect (a typical login) are
 * stored and sent on the next hop.
 */

/** A client certificate for servers that ask for one (mutual TLS). */
export interface ClientCertificate {
  /** "api.example.com", "api.example.com:8443", "*.example.com" or "*" for every host. */
  host: string;
  /** PKCS#12 bundle (.pfx/.p12). */
  pfx?: Uint8Array;
  passphrase?: string;
  /** PEM certificate and key. */
  cert?: string;
  key?: string;
}

export interface NetworkOptions {
  /** Proxy for every request: http://[user:pass@]host:port. */
  proxy?: string;
  /** Hosts that skip the proxy: "localhost", "*.internal", ".corp", "host:port", "*". */
  noProxy?: string[];
  /** Picks a proxy per URL (the app uses the system's proxy settings). Wins over `proxy`. */
  resolveProxy?: (url: string) => Promise<string | undefined>;
  /** Check servers' TLS certificates. Default true. */
  verifyTls?: boolean;
  /** Extra trusted CA certificates (PEM), on top of the built-in ones. */
  ca?: string[];
  clientCertificates?: ClientCertificate[];
  /** Where cookies are kept. Without a jar, cookies are neither stored nor sent. */
  cookieJar?: CookieJar;
  maxRedirects?: number;
}

export interface RawRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | Buffer;
}

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  /** The URL that answered (after redirects). */
  url: string;
}

/** Per-request switches that override the network defaults. */
export interface SendSwitches {
  cookies?: boolean;
  verifyTls?: boolean;
}

// ---------- proxy ----------

/** Does `host` (hostname, port) match a no-proxy entry? */
export function bypassesProxy(url: URL, noProxy: string[] = []): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return noProxy.some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return false;
    if (entry === '*') return true;
    const [name, entryPort] = entry.includes(':') && !entry.includes('[') ? entry.split(':') : [entry, undefined];
    if (entryPort && entryPort !== port) return false;
    if (name.startsWith('*.')) return host.endsWith(name.slice(1)) || host === name.slice(2);
    if (name.startsWith('.')) return host.endsWith(name) || host === name.slice(1);
    return host === name;
  });
}

/** "PROXY host:port; DIRECT" (Chromium's format) -> "http://host:port", or undefined for DIRECT. */
export function parsePacResult(pac: string): string | undefined {
  for (const part of pac.split(';')) {
    const m = /^\s*(PROXY|HTTPS)\s+(\S+)/i.exec(part);
    if (m) return `${m[1].toUpperCase() === 'HTTPS' ? 'https' : 'http'}://${m[2]}`;
    if (/^\s*DIRECT\s*$/i.test(part)) return undefined;
  }
  return undefined;
}

async function proxyFor(url: URL, net: NetworkOptions): Promise<string | undefined> {
  if (bypassesProxy(url, net.noProxy)) return undefined;
  if (net.resolveProxy) return net.resolveProxy(url.toString());
  return net.proxy || undefined;
}

// ---------- TLS ----------

function certFor(url: URL, certs: ClientCertificate[] = []): ClientCertificate | undefined {
  const host = url.hostname.toLowerCase();
  const withPort = `${host}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
  // The most specific entry wins: host:port, host, *.domain, *.
  return (
    certs.find((c) => c.host.toLowerCase() === withPort) ??
    certs.find((c) => c.host.toLowerCase() === host) ??
    certs.find((c) => c.host.startsWith('*.') && host.endsWith(c.host.slice(1).toLowerCase())) ??
    certs.find((c) => c.host === '*')
  );
}

const dispatchers = new Map<string, Dispatcher>();
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function dispatcherFor(url: URL, net: NetworkOptions, verifyTls: boolean): Promise<Dispatcher> {
  const cert = certFor(url, net.clientCertificates);
  const proxy = await proxyFor(url, net);
  const ca = net.ca?.length ? net.ca : undefined;
  const key = digest([proxy ?? '', verifyTls, ca ?? [], cert ? [cert.host, cert.cert, cert.key, cert.passphrase, cert.pfx && Buffer.from(cert.pfx).toString('base64')] : null]);
  let d = dispatchers.get(key);
  if (d) return d;

  const tls: Record<string, unknown> = { rejectUnauthorized: verifyTls };
  // Custom CAs are added to the built-in ones, not instead of them.
  if (ca) tls.ca = [...rootCertificates, ...ca];
  if (cert?.pfx) {
    tls.pfx = Buffer.from(cert.pfx);
    if (cert.passphrase) tls.passphrase = cert.passphrase;
  } else if (cert?.cert) {
    tls.cert = cert.cert;
    tls.key = cert.key;
    if (cert.passphrase) tls.passphrase = cert.passphrase;
  }
  d = proxy ? new ProxyAgent({ uri: proxy, requestTls: tls, proxyTls: { rejectUnauthorized: verifyTls } }) : new Agent({ connect: tls });
  dispatchers.set(key, d);
  return d;
}

// ---------- sending ----------

const hasHeader = (h: Record<string, string>, name: string) => Object.keys(h).some((k) => k.toLowerCase() === name);
const dropHeader = (h: Record<string, string>, name: string) => {
  for (const k of Object.keys(h)) if (k.toLowerCase() === name) delete h[k];
};
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Sends one request through the network settings, following redirects like a
 * browser: 303 (and 301/302 after a POST) become a GET without a body, and
 * credentials are not carried to another origin.
 */
export async function sendRaw(req: RawRequest, net: NetworkOptions = {}, switches: SendSwitches = {}, signal?: AbortSignal): Promise<RawResponse> {
  const jar = switches.cookies === false ? undefined : net.cookieJar;
  const verifyTls = switches.verifyTls ?? net.verifyTls ?? true;
  const maxRedirects = net.maxRedirects ?? 10;
  let url = new URL(req.url);
  let method = req.method;
  let body = req.body;
  const headers = { ...req.headers };

  for (let hop = 0; ; hop++) {
    const sent = { ...headers };
    if (jar) {
      const fromJar = await cookieHeaderFor(jar, url.toString());
      if (fromJar) {
        const own = Object.entries(sent).find(([k]) => k.toLowerCase() === 'cookie');
        // A Cookie header written in the request wins for the names it sets.
        if (own) {
          const ownNames = new Set(own[1].split(';').map((p) => p.split('=')[0].trim()));
          const extra = fromJar.split('; ').filter((p) => !ownNames.has(p.split('=')[0].trim()));
          if (extra.length) sent[own[0]] = `${own[1]}; ${extra.join('; ')}`;
        } else sent['Cookie'] = fromJar;
      }
    }
    const res = await request(url, {
      method: method as Dispatcher.HttpMethod,
      headers: sent,
      body,
      signal,
      dispatcher: await dispatcherFor(url, net, verifyTls),
    });
    if (jar) await storeSetCookies(jar, url.toString(), res.headers['set-cookie']);

    const location = res.headers.location;
    if (REDIRECTS.has(res.statusCode) && typeof location === 'string' && hop < maxRedirects) {
      await res.body.dump();
      const next = new URL(location, url);
      if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === 'POST')) {
        if (method !== 'HEAD') method = 'GET';
        body = undefined;
        dropHeader(headers, 'content-type');
        dropHeader(headers, 'content-length');
      }
      if (next.origin !== url.origin) {
        // Never hand credentials to another site.
        dropHeader(headers, 'authorization');
        dropHeader(headers, 'cookie');
      }
      url = next;
      continue;
    }
    return { status: res.statusCode, headers: res.headers, body: Buffer.from(await res.body.arrayBuffer()), url: url.toString() };
  }
}

export { hasHeader };
