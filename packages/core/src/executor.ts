import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { STATUS_CODES } from 'node:http';
import { Agent, interceptors, request, type Dispatcher } from 'undici';
import { resolveDeep, resolveString, type ResolveContext, type VariableScope } from './variables.js';
import type { Auth, HttpResponse, RequestDef, ResolvedRequest } from './types.js';

export const DEFAULT_TIMEOUT_MS = 30_000;

export interface PrepareOptions {
  scope: VariableScope;
  /** Collection root, used to resolve multipart file paths. */
  root?: string;
  /** Auth used when the request's auth is missing or "inherit". */
  inheritedAuth?: Auth;
}

export interface PreparedRequest {
  resolved: ResolvedRequest;
  url: string;
  init: RequestInit;
  unresolved: string[];
  timeoutMs: number;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const n = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === n);
}

export async function prepareRequest(def: RequestDef, opts: PrepareOptions): Promise<PreparedRequest> {
  const unresolved = new Set<string>();
  const ctx: ResolveContext = { scope: opts.scope, unresolved };

  let urlStr = resolveString(def.url.trim(), ctx);
  if (!/^https?:\/\//i.test(urlStr)) urlStr = 'http://' + urlStr;
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error(`Invalid URL: ${urlStr}`);
  }
  for (const [k, v] of Object.entries(resolveDeep(def.params ?? {}, ctx))) url.searchParams.append(k, String(v));

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(resolveDeep(def.headers ?? {}, ctx))) headers[k] = String(v);

  // Auth
  const auth = !def.auth || def.auth.type === 'inherit' ? opts.inheritedAuth : def.auth;
  if (auth) {
    const a = resolveDeep(auth, ctx);
    if (a.type === 'bearer' && !hasHeader(headers, 'authorization')) {
      headers['Authorization'] = `Bearer ${a.token}`;
    } else if (a.type === 'basic' && !hasHeader(headers, 'authorization')) {
      headers['Authorization'] = 'Basic ' + Buffer.from(`${a.username}:${a.password}`).toString('base64');
    } else if (a.type === 'apikey') {
      if (a.in === 'query') url.searchParams.append(a.key, a.value);
      else if (!hasHeader(headers, a.key)) headers[a.key] = a.value;
    }
  }

  // Body
  let body: BodyInit | undefined;
  let bodyPreview: string | undefined;
  const b = def.body;
  if (b && b.type !== 'none' && def.method !== 'GET' && def.method !== 'HEAD') {
    if (b.type === 'json') {
      body = typeof b.content === 'string' ? resolveString(b.content, ctx) : JSON.stringify(resolveDeep(b.content, ctx), null, 2);
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
      bodyPreview = body;
    } else if (b.type === 'text') {
      body = resolveString(b.content, ctx);
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = b.contentType ?? 'text/plain';
      bodyPreview = body;
    } else if (b.type === 'form') {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(resolveDeep(b.fields, ctx))) params.append(k, String(v));
      body = params;
      bodyPreview = params.toString();
      // fetch sets the urlencoded content-type automatically
    } else if (b.type === 'multipart') {
      const form = new FormData();
      const preview: string[] = [];
      for (const [k, v] of Object.entries(resolveDeep(b.fields ?? {}, ctx))) {
        form.append(k, String(v));
        preview.push(`${k}=${v}`);
      }
      for (const [k, file] of Object.entries(resolveDeep(b.files ?? {}, ctx))) {
        const full = path.resolve(opts.root ?? process.cwd(), String(file));
        const data = await readFile(full).catch(() => {
          throw new Error(`Cannot read file for field "${k}": ${full}`);
        });
        form.append(k, new Blob([data]), path.basename(full));
        preview.push(`${k}=@${path.basename(full)}`);
      }
      body = form;
      bodyPreview = preview.join('\n');
      // Let fetch set the multipart boundary
      for (const key of Object.keys(headers)) if (key.toLowerCase() === 'content-type') delete headers[key];
    }
  }

  return {
    url: url.toString(),
    init: { method: def.method, headers, body },
    resolved: { method: def.method, url: url.toString(), headers, bodyPreview },
    unresolved: [...unresolved],
    timeoutMs: def.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

// undici's low-level client is used instead of fetch(): fetch follows browser rules
// that get in the way of API testing (it blocks "unsafe" ports such as 6000 and
// forbids some headers). Redirects are followed like a browser would.
const dispatcher = new Agent().compose(interceptors.redirect({ maxRedirections: 10 }));

/** Turn FormData / URLSearchParams into bytes plus the matching Content-Type. */
async function encodeBody(body: BodyInit | undefined): Promise<{ data?: string | Buffer; contentType?: string }> {
  if (body === undefined || body === null) return {};
  if (typeof body === 'string') return { data: body };
  const r = new Response(body);
  return { data: Buffer.from(await r.arrayBuffer()), contentType: r.headers.get('content-type') ?? undefined };
}

export async function sendRequest(prepared: PreparedRequest, signal?: AbortSignal): Promise<HttpResponse> {
  const timeout = AbortSignal.timeout(prepared.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const headers = { ...(prepared.init.headers as Record<string, string>) };
  const { data, contentType } = await encodeBody(prepared.init.body ?? undefined);
  if (contentType && !hasHeader(headers, 'content-type')) headers['Content-Type'] = contentType;

  const start = performance.now();
  let buf: Buffer;
  let statusCode: number;
  let rawHeaders: Record<string, string | string[] | undefined>;
  try {
    const res = await request(prepared.url, {
      method: prepared.init.method as Dispatcher.HttpMethod,
      headers,
      body: data,
      signal: combined,
      dispatcher,
    });
    statusCode = res.statusCode;
    rawHeaders = res.headers;
    buf = Buffer.from(await res.body.arrayBuffer());
  } catch (err) {
    throw new Error(describeFetchError(err, prepared.timeoutMs, timeout.aborted));
  }
  const timeMs = Math.round(performance.now() - start);

  const resHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(k.toLowerCase() === 'set-cookie' ? '\n' : ', ') : v;
  }
  return parseResponse(statusCode, resHeaders, buf, timeMs);
}

function parseResponse(status: number, headers: Record<string, string>, buf: Buffer, timeMs: number): HttpResponse {
  const statusText = STATUS_CODES[status] ?? '';
  const text = buf.toString('utf8');
  let json: unknown;
  const ct = headers['content-type'] ?? '';
  if (ct.includes('json') || /^\s*[[{]/.test(text)) {
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
  }
  return { status, statusText, headers, body: text, json, sizeBytes: buf.length, timeMs };
}

function describeFetchError(err: unknown, timeoutMs: number, timedOut: boolean): string {
  const e = err as Error & { code?: string; cause?: { code?: string; message?: string } };
  if (timedOut || e.name === 'TimeoutError') return `Request timed out after ${timeoutMs} ms`;
  if (e.name === 'AbortError' || e.code === 'UND_ERR_ABORTED') return 'Request was cancelled';
  const code = e.code ?? e.cause?.code;
  if (code === 'ECONNREFUSED') return 'Connection refused. Is the server running?';
  if (code === 'ENOTFOUND') return 'Host not found (DNS lookup failed)';
  if (code === 'ECONNRESET') return 'Connection was reset by the server';
  if (code && (code.startsWith('CERT') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')) {
    return `TLS certificate error (${code})`;
  }
  return e.cause?.message ?? e.message;
}
