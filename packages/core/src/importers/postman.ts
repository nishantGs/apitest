import type { Assertion, Auth, Body, EnvironmentInput, HttpMethod, RequestDef, Variable } from '../types.js';
import { HTTP_METHODS } from '../types.js';
import { isObject, str, truncateName, Warnings, type ImportedCollection, type ImportedItem } from './common.js';

/*
 * Postman collection format v2.0 / v2.1 (what Postman exports today).
 * https://schema.postman.com/collection/json/v2.1.0/draft-07/docs/index.html
 *
 * The two versions differ mainly in auth: v2.1 stores auth parameters as a
 * list of { key, value }, v2.0 as an object. Both are handled.
 */

type Obj = Record<string, unknown>;

/** Dynamic variables that core understands; other {{$random...}} ones are reported. */
const SUPPORTED_DYNAMIC = new Set(['$guid', '$uuid', '$timestamp', '$isoTimestamp', '$randomInt']);

export function postmanVersion(doc: Obj): string {
  const schema = str((doc.info as Obj | undefined)?.schema);
  const m = /collection\/v(\d+\.\d+)/.exec(schema);
  return m ? m[1] : '2.1';
}

export function parsePostmanCollection(doc: Obj, warn: Warnings): ImportedCollection {
  const info = (doc.info ?? {}) as Obj;
  const dynamicSeen = new Set<string>();
  const ctx: Ctx = { warn, dynamicSeen };

  const variables: Record<string, string> = {};
  for (const v of asArray(doc.variable)) {
    if (!isObject(v) || v.disabled || !v.key) continue;
    variables[str(v.key)] = vars(str(v.value), ctx);
  }

  let auth: Auth | undefined;
  if (isObject(doc.auth)) auth = convertAuth(doc.auth, ctx, 'the collection');

  if (asArray(doc.event).some(hasScript)) {
    warn.add('Collection-level scripts were skipped. JavaScript scripting is not supported yet.');
  }

  const items = convertItems(asArray(doc.item), ctx);

  if (dynamicSeen.size) {
    warn.add(
      `These Postman dynamic variables are not supported and were left as-is: ${[...dynamicSeen].sort().join(', ')}. ` +
        'Supported: {{$guid}}, {{$timestamp}}, {{$isoTimestamp}}, {{$randomInt}}.',
    );
  }

  return { name: truncateName(str(info.name) || 'Imported collection'), variables, auth, items };
}

interface Ctx {
  warn: Warnings;
  dynamicSeen: Set<string>;
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function hasScript(ev: unknown): boolean {
  if (!isObject(ev) || !isObject(ev.script)) return false;
  return scriptLines(ev).some((l) => l.trim() && !l.trim().startsWith('//'));
}

function scriptLines(ev: Obj): string[] {
  const exec = (ev.script as Obj | undefined)?.exec;
  if (Array.isArray(exec)) return exec.map(str).flatMap((l) => l.split(/\r?\n/));
  return typeof exec === 'string' ? exec.split(/\r?\n/) : [];
}

/** Postman and apitest share the {{var}} syntax; only dynamic variables need checking. */
function vars(s: string, ctx: Ctx): string {
  return s.replace(/\{\{\s*(\$[\w.]+)\s*\}\}/g, (m, name: string) => {
    if (!SUPPORTED_DYNAMIC.has(name)) ctx.dynamicSeen.add(`{{${name}}}`);
    return m;
  });
}

function convertItems(list: unknown[], ctx: Ctx): ImportedItem[] {
  const out: ImportedItem[] = [];
  for (const raw of list) {
    if (!isObject(raw)) continue;
    const name = truncateName(str(raw.name) || 'Untitled');
    if (Array.isArray(raw.item)) {
      if (asArray(raw.event).some(hasScript)) ctx.warn.add(`Scripts on folder "${name}" were skipped.`);
      const folder: ImportedItem = { kind: 'folder', name, items: convertItems(raw.item, ctx) };
      // Requests without their own auth inherit this, the same as in Postman.
      if (isObject(raw.auth)) folder.auth = convertAuth(raw.auth, ctx, `folder "${name}"`);
      out.push(folder);
    } else if (raw.request !== undefined) {
      out.push({ kind: 'request', request: convertRequest(name, raw, ctx) });
    }
  }
  return out;
}

function convertRequest(name: string, item: Obj, ctx: Ctx): RequestDef {
  // `request` may be just a URL string.
  const req: Obj = typeof item.request === 'string' ? { url: item.request, method: 'GET' } : ((item.request ?? {}) as Obj);

  let method = str(req.method || 'GET').toUpperCase() as HttpMethod;
  if (!HTTP_METHODS.includes(method)) {
    ctx.warn.add(`Method ${method} is not supported; "${name}" was imported as GET.`);
    method = 'GET';
  }

  const { url, params } = convertUrl(req.url, ctx);
  const def: RequestDef = { name, method, url: url || 'http://localhost' };
  if (!url) ctx.warn.add(`"${name}" has no URL; it was set to http://localhost.`);
  if (Object.keys(params).length) def.params = params;

  const headers: Record<string, string> = {};
  for (const h of headerList(req.header)) headers[h.key] = vars(h.value, ctx);
  if (Object.keys(headers).length) def.headers = headers;

  const body = convertBody(req.body, headers, name, ctx);
  if (body) def.body = body;

  if (isObject(req.auth)) def.auth = convertAuth(req.auth, ctx, `"${name}"`);

  const { assert, extract } = convertScripts(item, name, ctx);
  if (assert.length) def.assert = assert;
  if (Object.keys(extract).length) def.extract = extract;
  return def;
}

function headerList(h: unknown): { key: string; value: string }[] {
  if (typeof h === 'string') {
    // Very old exports: "Key: value\nKey2: value2"
    return h
      .split(/\r?\n/)
      .map((l) => /^\s*([^:]+):\s*(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ key: m[1].trim(), value: m[2] }));
  }
  return asArray(h)
    .filter((x): x is Obj => isObject(x) && !x.disabled && !!x.key)
    .map((x) => ({ key: str(x.key), value: str(x.value) }));
}

/** Path variables like /users/:id become {{id}} (or the value given in Postman). */
function replacePathVars(url: string, values: Map<string, string>): string {
  const [base, ...rest] = url.split('?');
  const replaced = base.replace(/(^|\/):([A-Za-z_][\w-]*)(?=\/|$)/g, (_m, slash: string, key: string) => {
    const v = values.get(key);
    return `${slash}${v ? v : `{{${key}}}`}`;
  });
  return [replaced, ...rest].join('?');
}

function convertUrl(u: unknown, ctx: Ctx): { url: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  let raw = '';
  const pathVars = new Map<string, string>();

  if (typeof u === 'string') {
    raw = u;
  } else if (isObject(u)) {
    raw = str(u.raw);
    if (!raw) {
      // Rebuild from parts when there is no raw string.
      const host = Array.isArray(u.host) ? u.host.map(str).join('.') : str(u.host);
      const p = Array.isArray(u.path) ? u.path.map(str).join('/') : str(u.path);
      raw = `${u.protocol ? `${str(u.protocol)}://` : ''}${host}${u.port ? `:${str(u.port)}` : ''}${p ? `/${p}` : ''}`;
    }
    for (const v of asArray(u.variable)) {
      if (isObject(v) && v.key) pathVars.set(str(v.key), str(v.value));
    }
    // Structured query wins over the raw string: it also knows which entries are disabled.
    if (Array.isArray(u.query)) {
      for (const q of u.query) {
        if (isObject(q) && !q.disabled && q.key != null) params[str(q.key)] = vars(str(q.value), ctx);
      }
      raw = raw.split('?')[0];
    }
  }

  raw = raw.split('#')[0];
  const qIndex = raw.indexOf('?');
  if (qIndex >= 0) {
    for (const pair of raw.slice(qIndex + 1).split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const k = eq < 0 ? pair : pair.slice(0, eq);
      const v = eq < 0 ? '' : pair.slice(eq + 1);
      params[safeDecode(k)] = vars(safeDecode(v), ctx);
    }
    raw = raw.slice(0, qIndex);
  }
  return { url: vars(replacePathVars(raw.trim(), pathVars), ctx), params };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

const RAW_LANGUAGE_TYPES: Record<string, string> = {
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  javascript: 'application/javascript',
  text: 'text/plain',
};

function convertBody(b: unknown, headers: Record<string, string>, name: string, ctx: Ctx): Body | undefined {
  if (!isObject(b) || b.disabled) return undefined;
  const contentTypeHeader = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1];

  switch (b.mode) {
    case 'raw': {
      const raw = vars(str(b.raw), ctx);
      if (!raw.trim()) return undefined;
      const language = str(((b.options as Obj | undefined)?.raw as Obj | undefined)?.language);
      const looksJson = language === 'json' || /json/i.test(contentTypeHeader ?? '');
      if (looksJson) {
        try {
          return { type: 'json', content: JSON.parse(raw) };
        } catch {
          // Usually {{vars}} outside quotes; keep it byte-for-byte as text.
          return { type: 'text', content: raw, contentType: contentTypeHeader ? undefined : 'application/json' };
        }
      }
      return { type: 'text', content: raw, contentType: contentTypeHeader ? undefined : RAW_LANGUAGE_TYPES[language] };
    }
    case 'urlencoded': {
      const fields: Record<string, string> = {};
      for (const f of asArray(b.urlencoded)) {
        if (isObject(f) && !f.disabled && f.key != null) fields[str(f.key)] = vars(str(f.value), ctx);
      }
      return { type: 'form', fields };
    }
    case 'formdata': {
      const fields: Record<string, string> = {};
      const files: Record<string, string> = {};
      for (const f of asArray(b.formdata)) {
        if (!isObject(f) || f.disabled || f.key == null) continue;
        if (f.type === 'file') {
          const src = Array.isArray(f.src) ? str(f.src[0]) : str(f.src);
          files[str(f.key)] = src ? src.replace(/\\/g, '/') : 'path/to/file';
          ctx.warn.add(`File fields in "${name}" point to paths on the exporting machine. Update them to paths inside the collection folder.`);
        } else {
          fields[str(f.key)] = vars(str(f.value), ctx);
        }
      }
      const out: Body = { type: 'multipart' };
      if (Object.keys(fields).length) out.fields = fields;
      if (Object.keys(files).length) out.files = files;
      return out;
    }
    case 'graphql': {
      const g = (b.graphql ?? {}) as Obj;
      let variables: unknown = {};
      if (typeof g.variables === 'string' && g.variables.trim()) {
        try {
          variables = JSON.parse(g.variables);
        } catch {
          ctx.warn.add(`GraphQL variables in "${name}" are not valid JSON and were dropped.`);
        }
      } else if (isObject(g.variables)) variables = g.variables;
      return { type: 'json', content: { query: vars(str(g.query), ctx), variables } };
    }
    case 'file':
      ctx.warn.add(`Binary file body in "${name}" is not supported and was skipped.`);
      return undefined;
    default:
      return undefined;
  }
}

/** Reads one auth parameter from v2.1 ([{key, value}]) or v2.0 ({ key: value }) form. */
function authParam(auth: Obj, type: string, key: string): string {
  const p = auth[type];
  if (Array.isArray(p)) {
    const found = p.find((x) => isObject(x) && x.key === key) as Obj | undefined;
    return found ? str(found.value) : '';
  }
  return isObject(p) ? str(p[key]) : '';
}

function convertAuth(a: Obj, ctx: Ctx, where: string): Auth | undefined {
  const type = str(a.type);
  const p = (key: string) => vars(authParam(a, type, key), ctx);
  switch (type) {
    case 'noauth':
      return { type: 'none' };
    case 'inherit':
      return undefined;
    case 'bearer':
      return { type: 'bearer', token: p('token') };
    case 'basic':
      return { type: 'basic', username: p('username'), password: p('password') };
    case 'apikey':
      return { type: 'apikey', key: p('key'), value: p('value'), in: p('in') === 'query' ? 'query' : 'header' };
    case 'oauth2': {
      const token = p('accessToken');
      ctx.warn.add(
        `OAuth 2.0 on ${where} was converted to a bearer token${token ? '' : ' using {{accessToken}}'}. The token flow itself is not supported yet; set the token in an environment.`,
      );
      return { type: 'bearer', token: token || '{{accessToken}}' };
    }
    default:
      ctx.warn.add(`Auth type "${type}" on ${where} is not supported and was skipped.`);
      return undefined;
  }
}

/* ---------- test scripts ----------
 * Scripts are not run, but the most common one-liners map directly onto
 * declarative assertions and extracts. Everything else is reported.
 */

/** "jsonData.data[0].id" or ".a['b c']" after the response object -> "$.data[0].id" */
function toJsonPath(accessor: string): string | undefined {
  const rest = accessor.trim();
  if (!rest) return '$';
  if (!/^(\.[A-Za-z_$][\w$]*|\[\d+\]|\[(['"])[^'"]+\2\])+$/.test(rest)) return undefined;
  return '$' + rest;
}

function convertScripts(item: Obj, name: string, ctx: Ctx): { assert: Assertion[]; extract: Record<string, string> } {
  const assert: Assertion[] = [];
  const extract: Record<string, string> = {};

  for (const ev of asArray(item.event)) {
    if (!isObject(ev) || !hasScript(ev)) continue;
    if (ev.listen === 'prerequest') {
      ctx.warn.add(`Pre-request script in "${name}" was skipped. JavaScript scripting is not supported yet.`);
      continue;
    }
    if (ev.listen !== 'test') continue;

    const lines = scriptLines(ev);
    const source = lines.join('\n');
    // Names bound to the parsed body: `var jsonData = pm.response.json();`
    const bodyVars = new Set<string>(['pm.response.json()']);
    for (const m of source.matchAll(/(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:pm\.response\.json\(\)|JSON\.parse\(\s*responseBody\s*\))/g)) {
      bodyVars.add(m[1]);
    }
    const bodyRef = [...bodyVars].map((v) => v.replace(/[.()$]/g, '\\$&')).join('|');

    let unknown = 0;
    for (const line of lines) {
      const l = line.trim();
      if (!l || l.startsWith('//') || /^[})\];,\s]*$/.test(l)) continue;
      if (/^pm\.test\(.*function\s*\(\)\s*\{$|^pm\.test\(.*\(\)\s*=>\s*\{$/.test(l)) continue;
      if (/^(?:var|let|const)\s+[A-Za-z_$][\w$]*\s*=\s*(?:pm\.response\.json\(\)|JSON\.parse\(\s*responseBody\s*\));?$/.test(l)) continue;

      let m: RegExpExecArray | null;
      if ((m = /pm\.response\.to\.have\.status\(\s*(\d{3})\s*\)/.exec(l))) {
        assert.push({ target: 'status', op: 'equals', expected: Number(m[1]) });
      } else if ((m = /pm\.expect\(\s*pm\.response\.code\s*\)\.to\.(?:be\.)?(?:eql|equal|equals)\(\s*(\d{3})\s*\)/.exec(l))) {
        assert.push({ target: 'status', op: 'equals', expected: Number(m[1]) });
      } else if ((m = /pm\.expect\(\s*pm\.response\.code\s*\)\.to\.be\.oneOf\(\s*\[([\d\s,]+)\]\s*\)/.exec(l))) {
        assert.push({ target: 'status', op: 'in', expected: m[1].split(',').map((s) => Number(s.trim())).filter((n) => !Number.isNaN(n)) });
      } else if ((m = /tests\[.*\]\s*=\s*responseCode\.code\s*===?\s*(\d{3})/.exec(l))) {
        assert.push({ target: 'status', op: 'equals', expected: Number(m[1]) });
      } else if ((m = /pm\.expect\(\s*pm\.response\.responseTime\s*\)\.to\.be\.(?:below|lessThan)\(\s*(\d+)\s*\)/.exec(l))) {
        assert.push({ target: 'responseTime', op: 'lt', expected: Number(m[1]) });
      } else if ((m = /pm\.response\.to\.have\.header\(\s*(['"])([^'"]+)\1\s*\)/.exec(l))) {
        assert.push({ target: 'header', path: m[2], op: 'exists', expected: true });
      } else if ((m = /pm\.response\.to\.be\.(?:json|withBody)\b/.exec(l))) {
        // Implied by the JSONPath checks; nothing to add.
      } else if (
        (m = new RegExp(
          `(?:pm\\.(?:environment|collectionVariables|globals|variables)\\.set|postman\\.set(?:Environment|Global)Variable)\\(\\s*(['"])([\\w.-]+)\\1\\s*,\\s*(?:${bodyRef})((?:\\.[A-Za-z_$][\\w$]*|\\[\\d+\\]|\\[(['"])[^'"]+\\5\\])*)\\s*\\)`,
        ).exec(l))
      ) {
        const p = toJsonPath(m[3]);
        if (p) extract[m[2]] = p;
        else unknown++;
      } else if ((m = /pm\.(?:environment|collectionVariables|globals|variables)\.set\(\s*(['"])([\w.-]+)\1\s*,\s*pm\.response\.headers\.get\(\s*(['"])([^'"]+)\3\s*\)\s*\)/.exec(l))) {
        extract[m[2]] = `header:${m[4]}`;
      } else if (
        (m = new RegExp(
          `pm\\.expect\\(\\s*(?:${bodyRef})((?:\\.[A-Za-z_$][\\w$]*|\\[\\d+\\]|\\[(['"])[^'"]+\\2\\])+)\\s*\\)\\.to\\.(?:be\\.)?(?:eql|equal|equals)\\(\\s*(.+?)\\s*\\);?$`,
        ).exec(l))
      ) {
        const p = toJsonPath(m[1]);
        const expected = literal(m[3]);
        if (p && expected !== undefined) assert.push({ target: 'jsonpath', path: p, op: 'equals', expected });
        else unknown++;
      } else {
        unknown++;
      }
    }
    if (unknown > 0) {
      ctx.warn.add(
        `Test script in "${name}": ${unknown} line(s) could not be converted to assertions or extracts and were skipped.`,
      );
    }
  }
  return { assert, extract };
}

/** A JS literal from a script: number, boolean, null or quoted string. */
function literal(s: string): unknown {
  const t = s.trim();
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === 'true' || t === 'false') return t === 'true';
  if (t === 'null') return null;
  const m = /^(['"])(.*)\1$/.exec(t);
  return m ? m[2] : undefined;
}

/* ---------- environments ---------- */

export function parsePostmanEnvironment(doc: Obj, warn: Warnings): EnvironmentInput {
  const variables: Variable[] = [];
  for (const v of asArray(doc.values)) {
    if (!isObject(v) || v.key == null) continue;
    const out: Variable = { key: str(v.key), value: str(v.value) };
    // Secret values are kept here only until the store writes them to local state.
    if (v.type === 'secret') out.secret = true;
    if (v.enabled === false) out.enabled = false;
    variables.push(out);
  }
  if (variables.some((v) => v.secret && !v.value)) {
    warn.add('Postman does not export the current value of secret variables; fill in the empty ones before running.');
  }
  return { name: str(doc.name) || 'imported', variables };
}
