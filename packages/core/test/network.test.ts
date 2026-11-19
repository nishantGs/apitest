import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http, { type Server } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
// @ts-expect-error plain JS module without types
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { runRequest } from '../src/runner.js';
import { VariableScope } from '../src/variables.js';
import { bypassesProxy, parsePacResult, type NetworkOptions } from '../src/network.js';
import { deleteCookie, jarFromJSON, jarToJSON, listCookies, newCookieJar, putCookie } from '../src/cookies.js';
import type { RequestDef } from '../src/types.js';

const tls = (f: string) => readFileSync(path.resolve(import.meta.dirname, 'fixtures/tls', f));
const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const close = (s: Server) => new Promise<void>((r) => (s.closeAllConnections?.(), s.close(() => r())));
const send = (def: Omit<RequestDef, 'name'>, network?: NetworkOptions) =>
  runRequest({ name: 'r', ...def }, { scope: new VariableScope({}), network });

let demo: Server;
let base: string;
let port: number;
let secure: https.Server;
let secureBase: string;
let proxy: Server;
let proxyUrl: string;
const proxyHits: string[] = [];

beforeAll(async () => {
  demo = createDemoServer();
  port = await listen(demo);
  base = `http://127.0.0.1:${port}`;

  // HTTPS server with the test CA's certificate; it asks for (but doesn't require) a client certificate.
  secure = https.createServer({ key: tls('server.key'), cert: tls('server.pem'), ca: tls('ca.pem'), requestCert: true, rejectUnauthorized: false }, (req, res) => {
    const peer = (req.socket as import('node:tls').TLSSocket).getPeerCertificate();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ client: peer?.subject?.CN ?? null }));
  });
  secureBase = `https://localhost:${await listen(secure)}`;

  // A forward proxy: CONNECT tunnels, plus absolute-URL requests for plain HTTP.
  proxy = http.createServer((req, res) => {
    proxyHits.push(`GET ${req.url}`);
    const target = new URL(req.url!);
    const up = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    req.pipe(up);
  });
  proxy.on('connect', (req, socket, head) => {
    proxyHits.push(`CONNECT ${req.url}`);
    const [host, p] = req.url!.split(':');
    const up = net.connect(Number(p), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
});

afterAll(async () => {
  await Promise.all([close(demo), close(secure), close(proxy)]);
});

describe('TLS', () => {
  it('refuses an unknown certificate by default', async () => {
    const r = await send({ method: 'GET', url: `${secureBase}/` });
    expect(r.error).toMatch(/TLS certificate error/);
  });

  it('can skip the check globally or per request', async () => {
    expect((await send({ method: 'GET', url: `${secureBase}/` }, { verifyTls: false })).response?.status).toBe(200);
    expect((await send({ method: 'GET', url: `${secureBase}/`, options: { verifyTls: false } })).response?.status).toBe(200);
    // A request can also insist on the check when it is off globally.
    expect((await send({ method: 'GET', url: `${secureBase}/`, options: { verifyTls: true } }, { verifyTls: false })).error).toMatch(/TLS/);
  });

  it('trusts a custom CA', async () => {
    const r = await send({ method: 'GET', url: `${secureBase}/` }, { ca: [tls('ca.pem').toString()] });
    expect(r.response?.status).toBe(200);
  });

  it('sends a client certificate (PEM or PFX) only to its host', async () => {
    const ca = [tls('ca.pem').toString()];
    const pem = await send({ method: 'GET', url: `${secureBase}/` }, { ca, clientCertificates: [{ host: 'localhost', cert: tls('client.pem').toString(), key: tls('client.key').toString() }] });
    expect(pem.response?.json).toEqual({ client: 'apitest-client' });
    const pfx = await send({ method: 'GET', url: `${secureBase}/` }, { ca, clientCertificates: [{ host: '*', pfx: tls('client.pfx'), passphrase: 'test' }] });
    expect(pfx.response?.json).toEqual({ client: 'apitest-client' });
    const other = await send({ method: 'GET', url: `${secureBase}/` }, { ca, clientCertificates: [{ host: 'api.example.com', pfx: tls('client.pfx'), passphrase: 'test' }] });
    expect(other.response?.json).toEqual({ client: null });
  });
});

describe('proxy', () => {
  it('goes through the proxy, except for bypassed hosts', async () => {
    proxyHits.length = 0;
    const via = await send({ method: 'GET', url: `${base}/echo?via=proxy` }, { proxy: proxyUrl });
    expect(via.response?.status).toBe(200);
    expect(proxyHits.length).toBe(1);

    proxyHits.length = 0;
    const direct = await send({ method: 'GET', url: `${base}/echo?via=direct` }, { proxy: proxyUrl, noProxy: ['127.0.0.1'] });
    expect(direct.response?.status).toBe(200);
    expect(proxyHits).toEqual([]);
  });

  it('can pick the proxy per URL (the system proxy in the app)', async () => {
    proxyHits.length = 0;
    const asked: string[] = [];
    // "localhost" rather than 127.0.0.1: a connection of its own, not one kept open by the test above.
    const viaName = proxyUrl.replace('127.0.0.1', 'localhost');
    const r = await send({ method: 'GET', url: `${base}/echo?via=resolver` }, { resolveProxy: async (u) => (asked.push(u), viaName) });
    expect(r.response?.status).toBe(200);
    expect(asked).toEqual([`${base}/echo?via=resolver`]);
    expect(proxyHits.length).toBe(1);
  });

  it('matches bypass entries and reads PAC answers', () => {
    const u = (s: string) => new URL(s);
    expect(bypassesProxy(u('http://api.internal/x'), ['*.internal'])).toBe(true);
    expect(bypassesProxy(u('http://internal/x'), ['.internal'])).toBe(true);
    expect(bypassesProxy(u('http://localhost:8080/'), ['localhost:8080'])).toBe(true);
    expect(bypassesProxy(u('http://localhost:9090/'), ['localhost:8080'])).toBe(false);
    expect(bypassesProxy(u('https://example.com/'), ['*'])).toBe(true);
    expect(parsePacResult('PROXY corp:3128; DIRECT')).toBe('http://corp:3128');
    expect(parsePacResult('DIRECT')).toBeUndefined();
  });
});

describe('cookies and redirects', () => {
  const login = { method: 'POST' as const, url: '', body: { type: 'json' as const, content: { username: 'admin', password: 'secret' } } };

  it('keeps a cookie set on a redirect and sends it back', async () => {
    const jar = newCookieJar();
    const r = await send({ ...login, url: `${base}/cookie/login` }, { cookieJar: jar });
    expect(r.response?.status).toBe(200); // 303 -> GET /cookie/me, logged in
    expect(r.response?.json).toEqual({ user: 'admin' });
    expect((await send({ method: 'GET', url: `${base}/cookie/me` }, { cookieJar: jar })).response?.status).toBe(200);

    // Turned off for one request: no cookie is sent.
    expect((await send({ method: 'GET', url: `${base}/cookie/me`, options: { cookies: false } }, { cookieJar: jar })).response?.status).toBe(401);
    // Without a jar there is no session at all.
    expect((await send({ ...login, url: `${base}/cookie/login` })).response?.status).toBe(401);
  });

  it('lists, edits, deletes and saves cookies', async () => {
    const jar = newCookieJar();
    await send({ ...login, url: `${base}/cookie/login` }, { cookieJar: jar });
    const [session] = await listCookies(jar);
    expect(session).toMatchObject({ domain: '127.0.0.1', path: '/', name: 'session', httpOnly: true, hostOnly: true });

    const copy = await jarFromJSON(JSON.parse(JSON.stringify(await jarToJSON(jar))));
    expect((await send({ method: 'GET', url: `${base}/cookie/me` }, { cookieJar: copy })).response?.status).toBe(200);

    await deleteCookie(copy, '127.0.0.1', '/', 'session');
    expect((await send({ method: 'GET', url: `${base}/cookie/me` }, { cookieJar: copy })).response?.status).toBe(401);

    await putCookie(copy, { domain: '127.0.0.1', path: '/', name: 'session', value: session.value });
    expect((await send({ method: 'GET', url: `${base}/cookie/me` }, { cookieJar: copy })).response?.status).toBe(200);
  });

  it('follows redirects like a browser', async () => {
    const see = await send({ method: 'POST', url: `${base}/redirect?to=/echo&status=303`, body: { type: 'text', content: 'hi' } });
    expect(see.response?.json).toMatchObject({ method: 'GET', body: '' });
    const keep = await send({ method: 'POST', url: `${base}/redirect?to=/echo&status=307`, body: { type: 'text', content: 'hi' } });
    expect(keep.response?.json).toMatchObject({ method: 'POST', body: 'hi' });

    // Credentials stay on the same origin.
    const auth = { type: 'bearer' as const, token: 'T' };
    const same = await send({ method: 'GET', url: `${base}/redirect?to=/echo`, auth });
    expect((same.response?.json as { headers: Record<string, string> }).headers.authorization).toBe('Bearer T');
    const cross = await send({ method: 'GET', url: `${base}/redirect?to=${encodeURIComponent(`http://localhost:${port}/echo`)}`, auth });
    expect((cross.response?.json as { headers: Record<string, string> }).headers.authorization).toBeUndefined();
  });
});
