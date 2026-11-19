import { STATUS_CODES } from 'node:http';
import type { Assertion, Auth, Body, EnvironmentInput, HttpMethod, OAuth2Auth, RequestDef } from '../types.js';
import { isObject, str, truncateName, Warnings, type ImportedCollection, type ImportedExample, type ImportedItem } from './common.js';

/*
 * OpenAPI 3.0 / 3.1 and Swagger 2.0.
 *
 * Every operation becomes a request, grouped into folders by its first tag.
 * Path parameters become {{variables}}; required query/header parameters and
 * request bodies get example values (from the spec's examples, or generated
 * from the schema). A status assertion is added for the first 2xx response.
 */

type Obj = Record<string, unknown>;

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const SKIP_HEADERS = new Set(['accept', 'content-type', 'authorization']);
const MAX_DEPTH = 8;

export interface OpenApiImport {
  collection: ImportedCollection;
  environments: EnvironmentInput[];
}

export function parseOpenApi(doc: Obj, warn: Warnings): OpenApiImport {
  const isSwagger2 = str(doc.swagger).startsWith('2');
  const spec = new Spec(doc, warn);
  const info = (doc.info ?? {}) as Obj;
  const name = truncateName(str(info.title) || 'Imported API');

  // ----- base URL -----
  const environments: EnvironmentInput[] = [];
  let baseUrl: string;
  if (isSwagger2) {
    const scheme = Array.isArray(doc.schemes) && doc.schemes.length ? str(doc.schemes.includes('https') ? 'https' : doc.schemes[0]) : 'https';
    if (!doc.host) warn.add('The spec has no "host"; baseUrl was set to http://localhost. Change it in collection.yaml or an environment.');
    baseUrl = doc.host ? `${scheme}://${str(doc.host)}${str(doc.basePath)}` : `http://localhost${str(doc.basePath)}`;
  } else {
    const servers = (Array.isArray(doc.servers) ? doc.servers : []).filter(isObject);
    const urls = servers.map((s) => serverUrl(s, warn));
    baseUrl = urls[0] ?? 'http://localhost';
    if (!urls.length) warn.add('The spec has no "servers"; baseUrl was set to http://localhost. Change it in collection.yaml or an environment.');
    if (servers.length > 1) {
      const used = new Set<string>();
      servers.forEach((s, i) => {
        let envName = str(s.description) || hostOf(urls[i]) || `server ${i + 1}`;
        envName = truncateName(envName, 60);
        while (used.has(envName)) envName += ` ${i + 1}`;
        used.add(envName);
        environments.push({ name: envName, variables: [{ key: 'baseUrl', value: urls[i] }] });
      });
    }
  }
  baseUrl = baseUrl.replace(/\/+$/, '');

  // ----- auth -----
  const schemes = isSwagger2 ? ((doc.securityDefinitions ?? {}) as Obj) : ((((doc.components ?? {}) as Obj).securitySchemes ?? {}) as Obj);
  const neededVars = new Set<string>();
  const authFor = (security: unknown): Auth | undefined => {
    if (!Array.isArray(security)) return undefined;
    if (security.length === 0 || security.every((r) => isObject(r) && Object.keys(r).length === 0)) return { type: 'none' };
    const first = security.find((r) => isObject(r) && Object.keys(r).length > 0) as Obj | undefined;
    if (!first) return { type: 'none' };
    const schemeName = Object.keys(first)[0];
    if (Object.keys(first).length > 1) warn.add(`Operations that need several auth schemes at once use only the first ("${schemeName}").`);
    return convertScheme(schemeName, spec.deref(schemes[schemeName]), warn, neededVars);
  };
  const globalAuth = authFor(doc.security);
  const globalKey = JSON.stringify(globalAuth ?? null);

  // ----- operations -----
  const variables: Record<string, string> = { baseUrl };
  const folders = new Map<string, ImportedItem[]>();
  const rootItems: { path: string; item: ImportedItem }[] = [];
  // Order folders like the spec's top-level tag list, then by first use.
  for (const t of Array.isArray(doc.tags) ? doc.tags : []) {
    if (isObject(t) && t.name) folders.set(str(t.name), []);
  }

  const paths = (doc.paths ?? {}) as Obj;
  for (const [p, rawItem] of Object.entries(paths)) {
    const pathItem = spec.deref(rawItem);
    if (!isObject(pathItem)) continue;
    for (const method of METHODS) {
      const op = pathItem[method.toLowerCase()];
      if (!isObject(op)) continue;
      const def = convertOperation(p, method, op, pathItem, { spec, warn, isSwagger2, doc, variables });

      if (op.security !== undefined) {
        const auth = authFor(op.security);
        if (JSON.stringify(auth ?? null) !== globalKey) def.auth = auth ?? { type: 'none' };
      }

      def.importedFrom = `openapi:${op.operationId ? str(op.operationId) : `${method} ${p}`}`;
      const tag = Array.isArray(op.tags) && op.tags.length ? str(op.tags[0]) : '';
      const examples = responseExamples(op.responses, spec, isSwagger2);
      const item: ImportedItem = examples.length ? { kind: 'request', request: def, examples } : { kind: 'request', request: def };
      if (tag) {
        if (!folders.has(tag)) folders.set(tag, []);
        folders.get(tag)!.push(item);
      } else rootItems.push({ path: p, item });
    }
  }

  // Many untagged operations (Stripe has 600+) would be a wall of files.
  // Group them by their first meaningful path segment instead: /v1/customers/{id} -> "customers".
  const loose: ImportedItem[] = [];
  if (rootItems.length > 10) {
    for (const { path: p, item } of rootItems) {
      const segment = p.split('/').find((s) => s && !/^v\d+(\.\d+)*$/i.test(s) && s !== 'api' && !s.startsWith('{'));
      if (!segment) {
        loose.push(item);
        continue;
      }
      if (!folders.has(segment)) folders.set(segment, []);
      folders.get(segment)!.push(item);
    }
  } else loose.push(...rootItems.map((r) => r.item));

  const items: ImportedItem[] = [];
  for (const [tag, list] of folders) {
    if (list.length) items.push({ kind: 'folder', name: truncateName(tag), importedFrom: `openapi:tag:${tag}`, items: list });
  }
  items.push(...loose);

  if (neededVars.size) {
    warn.add(`Set these variables in an environment before sending: ${[...neededVars].map((v) => `{{${v}}}`).join(', ')}.`);
  }

  return { collection: { name, variables, auth: globalAuth?.type === 'none' ? undefined : globalAuth, items }, environments };
}

function hostOf(url?: string): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

function serverUrl(server: Obj, warn: Warnings): string {
  let url = str(server.url);
  const vars = isObject(server.variables) ? server.variables : {};
  url = url.replace(/\{([^}]+)\}/g, (_m, v: string) => {
    const def = (vars as Obj)[v];
    return isObject(def) && def.default != null ? str(def.default) : `{{${v}}}`;
  });
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    warn.add(`Server URL "${str(server.url)}" is relative; it was prefixed with http://localhost.`);
    url = 'http://localhost' + (url.startsWith('/') ? url : `/${url}`);
  }
  return url;
}

function convertScheme(name: string, s: unknown, warn: Warnings, needed: Set<string>): Auth | undefined {
  if (!isObject(s)) {
    warn.add(`Security scheme "${name}" is not defined in the spec and was skipped.`);
    return undefined;
  }
  const type = str(s.type);
  const scheme = str(s.scheme).toLowerCase();
  if (type === 'basic' || (type === 'http' && scheme === 'basic')) {
    needed.add('username').add('password');
    return { type: 'basic', username: '{{username}}', password: '{{password}}' };
  }
  if (type === 'http' && scheme === 'bearer') {
    needed.add('token');
    return { type: 'bearer', token: '{{token}}' };
  }
  if (type === 'apiKey') {
    if (s.in === 'cookie') {
      warn.add(`API key "${name}" is sent as a cookie, which is not supported yet; add a Cookie header instead.`);
      return undefined;
    }
    needed.add('apiKey');
    return { type: 'apikey', key: str(s.name), value: '{{apiKey}}', in: s.in === 'query' ? 'query' : 'header' };
  }
  if (type === 'oauth2') {
    // OpenAPI 3: flows.clientCredentials / flows.authorizationCode; Swagger 2: flow "application" / "accessCode".
    const flows = isObject(s.flows) ? (s.flows as Obj) : {};
    const cc = isObject(flows.clientCredentials) ? (flows.clientCredentials as Obj) : s.flow === 'application' ? s : undefined;
    const ac = isObject(flows.authorizationCode) ? (flows.authorizationCode as Obj) : s.flow === 'accessCode' ? s : undefined;
    const flow = cc ?? ac;
    if (flow && flow.tokenUrl) {
      const abs = (u: unknown) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(str(u)) ? str(u) : `{{baseUrl}}${str(u).startsWith('/') ? '' : '/'}${str(u)}`);
      const scopes = isObject(flow.scopes) ? Object.keys(flow.scopes) : [];
      const out: OAuth2Auth = {
        type: 'oauth2',
        grant: cc ? 'client_credentials' : 'authorization_code',
        tokenUrl: abs(flow.tokenUrl),
        clientId: '{{clientId}}',
        clientSecret: '{{clientSecret}}',
      };
      if (scopes.length) out.scope = scopes.join(' ');
      if (!cc) out.authUrl = abs(flow.authorizationUrl);
      needed.add('clientId').add('clientSecret');
      return out;
    }
  }
  if (type === 'oauth2' || type === 'openIdConnect') {
    needed.add('token');
    const flowNames = isObject(s.flows) ? Object.keys(s.flows).join(', ') : str(s.flow);
    warn.add(
      `"${name}" (${type}${flowNames ? `, ${flowNames}` : ''}) was converted to a bearer token: only the client credentials and authorization code flows are supported. Get a token yourself and set {{token}}.`,
    );
    return { type: 'bearer', token: '{{token}}' };
  }
  warn.add(`Security scheme "${name}" (${type} ${scheme}) is not supported and was skipped.`);
  return undefined;
}

interface OpCtx {
  spec: Spec;
  warn: Warnings;
  isSwagger2: boolean;
  doc: Obj;
  variables: Record<string, string>;
}

function convertOperation(p: string, method: HttpMethod, op: Obj, pathItem: Obj, ctx: OpCtx): RequestDef {
  const { spec, warn } = ctx;
  const name = truncateName(str(op.summary) || str(op.operationId) || `${method} ${p}`);

  // Path-level parameters apply unless the operation overrides them (same name + in).
  const params = new Map<string, Obj>();
  for (const raw of [...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
    const prm = spec.deref(raw);
    if (isObject(prm) && prm.name) params.set(`${str(prm.in)}:${str(prm.name)}`, prm);
  }

  const url = '{{baseUrl}}' + p.replace(/\{([^}]+)\}/g, (_m, v: string) => `{{${v}}}`);
  const def: RequestDef = { name, method, url };
  const query: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const formParams: Obj[] = [];
  let bodyParam: Obj | undefined;

  for (const prm of params.values()) {
    const pname = str(prm.name);
    const value = paramExample(prm, spec);
    switch (prm.in) {
      case 'path':
        // Shared across requests as a collection variable, so one value serves every endpoint.
        if (value !== undefined && !(pname in ctx.variables)) ctx.variables[pname] = str(value);
        break;
      case 'query':
        if (prm.required || value !== undefined) query[pname] = Array.isArray(value) ? value.map(str).join(',') : str(value);
        break;
      case 'header':
        if (!SKIP_HEADERS.has(pname.toLowerCase()) && (prm.required || value !== undefined)) headers[pname] = str(value);
        break;
      case 'body':
        bodyParam = prm;
        break;
      case 'formData':
        formParams.push(prm);
        break;
    }
  }
  if (Object.keys(query).length) def.params = query;

  const body = ctx.isSwagger2 ? swagger2Body(op, bodyParam, formParams, ctx) : oas3Body(op, name, spec, warn);
  if (body?.contentTypeHeader) headers['Content-Type'] = body.contentTypeHeader;
  if (Object.keys(headers).length) def.headers = headers;
  if (body?.body) def.body = body.body;

  const assert = statusAssertions(op.responses);
  if (assert.length) def.assert = assert;
  if (op.deprecated) def.name = truncateName(`${name} (deprecated)`);
  return def;
}

function paramExample(prm: Obj, spec: Spec): unknown {
  if (prm.example !== undefined) return prm.example;
  if (prm['x-example'] !== undefined) return prm['x-example'];
  if (isObject(prm.examples)) {
    const first = spec.deref(Object.values(prm.examples)[0]);
    if (isObject(first) && first.value !== undefined) return first.value;
  }
  const schema = spec.deref(prm.schema) ?? prm; // Swagger 2 puts type/default on the parameter itself
  if (isObject(schema)) {
    if (schema.example !== undefined) return schema.example;
    if (schema.default !== undefined) return schema.default;
    if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  }
  return undefined;
}

/**
 * Response examples given in the spec become saved examples, named
 * "<status> <example name or description>". Schemas alone don't: a generated
 * body would only be a guess. `default` and `2XX` ranges have no status, so
 * they are skipped.
 */
function responseExamples(responses: unknown, spec: Spec, isSwagger2: boolean): ImportedExample[] {
  if (!isObject(responses)) return [];
  const out: ImportedExample[] = [];
  const names = new Set<string>();
  const add = (status: number, label: string, contentType: string, value: unknown) => {
    let name = truncateName(`${status} ${label}`.trim(), 80);
    for (let i = 2; names.has(name); i++) name = `${truncateName(`${status} ${label}`.trim(), 76)} ${i}`;
    names.add(name);
    const body = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    out.push({
      name,
      response: { status, statusText: STATUS_CODES[status] ?? '', headers: { 'Content-Type': contentType }, ...(body ? { body } : {}) },
    });
  };
  for (const [code, raw] of Object.entries(responses)) {
    if (!/^\d{3}$/.test(code)) continue;
    const status = Number(code);
    const r = spec.deref(raw);
    if (!isObject(r)) continue;
    const firstLine = str(r.description).split(/\r?\n/)[0].trim();
    const description = firstLine ? truncateName(firstLine, 60) : '';
    if (isSwagger2) {
      // Swagger 2: examples: { "application/json": <value> }
      if (isObject(r.examples)) for (const [mime, value] of Object.entries(r.examples)) add(status, description, mime, value);
      continue;
    }
    if (!isObject(r.content)) continue;
    for (const [mime, mediaRaw] of Object.entries(r.content as Obj)) {
      const media = spec.deref(mediaRaw);
      if (!isObject(media)) continue;
      if (media.example !== undefined) add(status, description, mime, media.example);
      if (isObject(media.examples)) {
        for (const [exName, exRaw] of Object.entries(media.examples)) {
          const ex = spec.deref(exRaw);
          // externalValue points at another file, which an import can't follow.
          if (isObject(ex) && ex.value !== undefined) add(status, str(ex.summary) || exName, mime, ex.value);
        }
      }
    }
  }
  return out;
}

function statusAssertions(responses: unknown): Assertion[] {
  if (!isObject(responses)) return [];
  const codes = Object.keys(responses);
  const exact = codes.find((c) => /^2\d\d$/.test(c));
  if (exact) return [{ target: 'status', op: 'equals', expected: Number(exact) }];
  if (codes.some((c) => /^2xx$/i.test(c))) {
    return [
      { target: 'status', op: 'gte', expected: 200 },
      { target: 'status', op: 'lt', expected: 300 },
    ];
  }
  return [];
}

interface BodyResult {
  body?: Body;
  contentTypeHeader?: string;
}

const isJsonType = (t: string) => /^application\/(.+\+)?json\b/i.test(t) || t === '*/*';

function oas3Body(op: Obj, name: string, spec: Spec, warn: Warnings): BodyResult | undefined {
  const rb = spec.deref(op.requestBody);
  if (!isObject(rb) || !isObject(rb.content)) return undefined;
  const content = rb.content as Obj;
  const types = Object.keys(content);
  if (!types.length) return undefined;
  const pick = types.find(isJsonType) ?? types.find((t) => t === 'application/x-www-form-urlencoded') ?? types.find((t) => t === 'multipart/form-data') ?? types[0];
  const media = (content[pick] ?? {}) as Obj;

  let value: unknown;
  if (media.example !== undefined) value = media.example;
  else if (isObject(media.examples) && Object.keys(media.examples).length) {
    const ex = spec.deref(Object.values(media.examples)[0]);
    value = isObject(ex) ? ex.value : undefined;
  }
  const fromExample = value !== undefined;
  if (value === undefined) value = spec.sample(media.schema, 'request');

  if (isJsonType(pick)) {
    return { body: { type: 'json', content: value ?? {} }, contentTypeHeader: pick === 'application/json' || pick === '*/*' ? undefined : pick };
  }
  if (pick === 'application/x-www-form-urlencoded' || pick === 'multipart/form-data') {
    const schema = spec.deref(media.schema);
    const props = isObject(schema) && isObject(schema.properties) ? (schema.properties as Obj) : {};
    const required = new Set(isObject(schema) && Array.isArray(schema.required) ? schema.required.map(str) : []);
    const fields: Record<string, string> = {};
    const files: Record<string, string> = {};
    const v = isObject(value) ? value : {};
    for (const key of new Set([...Object.keys(props), ...Object.keys(v)])) {
      const ps = spec.deref(props[key]);
      const isFile = isObject(ps) && (ps.format === 'binary' || ps.format === 'base64' || (ps.type === 'array' && isObject(spec.deref(ps.items)) && (spec.deref(ps.items) as Obj).format === 'binary'));
      if (isFile && pick === 'multipart/form-data') {
        files[key] = 'path/to/file';
        continue;
      }
      // Form APIs (Stripe, for example) have dozens of optional fields; sending
      // placeholder values for all of them gets the request rejected. Keep
      // required fields and fields the spec gives a real value for.
      const concrete = isObject(ps) && (ps.example !== undefined || ps.default !== undefined || ps.const !== undefined || Array.isArray(ps.enum));
      if (!fromExample && Object.keys(props).length && !required.has(key) && !concrete) continue;
      flattenForm(key, v[key] ?? '', fields);
    }
    if (Object.keys(files).length) warn.add(`File upload fields were set to "path/to/file"; point them at real files inside the collection folder.`);
    if (pick === 'application/x-www-form-urlencoded') return { body: { type: 'form', fields } };
    const body: Body = { type: 'multipart' };
    if (Object.keys(fields).length) body.fields = fields;
    if (Object.keys(files).length) body.files = files;
    return { body };
  }
  if (/^text\/|xml/i.test(pick)) {
    return { body: { type: 'text', content: typeof value === 'string' ? value : '', contentType: pick } };
  }
  warn.add(`Request body type "${pick}" in "${name}" is not supported; the body was left empty.`);
  return undefined;
}

/** Nested form values use bracket keys: { a: { b: 1 }, c: [x] } -> a[b]=1, c[0]=x */
function flattenForm(key: string, value: unknown, out: Record<string, string>): void {
  if (Array.isArray(value)) value.forEach((v, i) => flattenForm(`${key}[${i}]`, v, out));
  else if (isObject(value)) for (const [k, v] of Object.entries(value)) flattenForm(`${key}[${k}]`, v, out);
  else out[key] = str(value);
}

function swagger2Body(op: Obj, bodyParam: Obj | undefined, formParams: Obj[], ctx: OpCtx): BodyResult | undefined {
  const consumes = (Array.isArray(op.consumes) ? op.consumes : Array.isArray(ctx.doc.consumes) ? ctx.doc.consumes : []).map(str);
  if (bodyParam) {
    const value = bodyParam['x-example'] ?? ctx.spec.sample(bodyParam.schema, 'request');
    const type = consumes.find(isJsonType) ?? consumes[0] ?? 'application/json';
    if (isJsonType(type)) return { body: { type: 'json', content: value ?? {} }, contentTypeHeader: type === 'application/json' ? undefined : type };
    return { body: { type: 'text', content: typeof value === 'string' ? value : '', contentType: type } };
  }
  if (formParams.length) {
    const multipart = consumes.includes('multipart/form-data') || formParams.some((f) => f.type === 'file');
    const fields: Record<string, string> = {};
    const files: Record<string, string> = {};
    for (const f of formParams) {
      if (f.type === 'file') files[str(f.name)] = 'path/to/file';
      else {
        const value = paramExample(f, ctx.spec);
        if (f.required || value !== undefined) fields[str(f.name)] = str(value ?? '');
      }
    }
    if (Object.keys(files).length) ctx.warn.add(`File upload fields were set to "path/to/file"; point them at real files inside the collection folder.`);
    if (!multipart) return { body: { type: 'form', fields } };
    const body: Body = { type: 'multipart' };
    if (Object.keys(fields).length) body.fields = fields;
    if (Object.keys(files).length) body.files = files;
    return { body };
  }
  return undefined;
}

/** $ref resolution and example generation over one spec document. */
class Spec {
  constructor(
    private doc: Obj,
    private warn: Warnings,
  ) {}

  /** Follows local $refs ("#/components/schemas/User"). External refs are reported and dropped. */
  deref(v: unknown, seen = new Set<string>()): unknown {
    let cur = v;
    while (isObject(cur) && typeof cur.$ref === 'string') {
      const ref = cur.$ref;
      if (!ref.startsWith('#/')) {
        this.warn.add(`External references like "${ref.split('#')[0]}" are not supported; those parts were left empty.`);
        return undefined;
      }
      if (seen.has(ref)) return undefined;
      seen.add(ref);
      cur = ref
        .slice(2)
        .split('/')
        .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce<unknown>((o, key) => (isObject(o) ? o[key] : undefined), this.doc);
      if (cur === undefined) this.warn.add(`Reference "${ref}" was not found in the spec.`);
    }
    return cur;
  }

  /** True if the schema is, or is composed from, a $ref that is already being expanded. */
  private refersBack(schema: unknown, stack: string[]): boolean {
    if (!isObject(schema)) return false;
    if (typeof schema.$ref === 'string' && stack.includes(schema.$ref)) return true;
    const d = this.deref(schema);
    if (!isObject(d)) return false;
    for (const key of ['allOf', 'oneOf', 'anyOf'] as const) {
      const parts = d[key];
      if (Array.isArray(parts) && parts.some((p) => isObject(p) && typeof p.$ref === 'string' && stack.includes(p.$ref))) return true;
    }
    if (d.type === 'array' && isObject(d.items)) return this.refersBack(d.items, stack);
    return false;
  }

  /** Builds an example value from a JSON schema. `mode` skips readOnly (request) or writeOnly (response) fields. */
  sample(schemaIn: unknown, mode: 'request' | 'response', depth = 0, stack: string[] = []): unknown {
    const ref = isObject(schemaIn) && typeof schemaIn.$ref === 'string' ? schemaIn.$ref : undefined;
    if (ref && stack.includes(ref)) return undefined; // recursive schema
    const nextStack = ref ? [...stack, ref] : stack;
    const s = this.deref(schemaIn);
    if (!isObject(s) || depth > MAX_DEPTH) return undefined;

    if (s.example !== undefined) return s.example;
    if (Array.isArray(s.examples) && s.examples.length) return s.examples[0];
    if (s.default !== undefined) return s.default;
    if (s.const !== undefined) return s.const;
    if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];

    if (Array.isArray(s.allOf)) {
      const parts = s.allOf.map((x) => this.sample(x, mode, depth + 1, nextStack));
      if (parts.every((x) => isObject(x) || x === undefined)) return Object.assign({}, ...parts.filter(isObject));
      return parts.find((x) => x !== undefined);
    }
    for (const key of ['oneOf', 'anyOf'] as const) {
      const options = s[key];
      if (Array.isArray(options) && options.length) return this.sample(options[0], mode, depth + 1, nextStack);
    }

    let type = Array.isArray(s.type) ? str(s.type.find((t) => t !== 'null') ?? s.type[0]) : str(s.type);
    if (!type) type = isObject(s.properties) ? 'object' : s.items ? 'array' : '';

    switch (type) {
      case 'object': {
        const out: Obj = {};
        const props = isObject(s.properties) ? s.properties : {};
        for (const [k, ps] of Object.entries(props)) {
          const d = this.deref(ps);
          if (isObject(d) && ((mode === 'request' && d.readOnly) || (mode === 'response' && d.writeOnly))) continue;
          if (this.refersBack(ps, nextStack)) continue; // e.g. User.manager -> User: leave it out
          const v = this.sample(ps, mode, depth + 1, nextStack);
          if (v !== undefined) out[k] = v;
        }
        return out;
      }
      case 'array': {
        const item = this.sample(s.items, mode, depth + 1, nextStack);
        return item === undefined ? [] : [item];
      }
      case 'string':
        switch (s.format) {
          case 'date-time':
            return '2024-01-01T00:00:00Z';
          case 'date':
            return '2024-01-01';
          case 'email':
            return 'user@example.com';
          case 'uuid':
            return '{{$guid}}';
          case 'uri':
          case 'url':
            return 'https://example.com';
          case 'binary':
          case 'byte':
            return '';
          default:
            return 'string';
        }
      case 'integer':
      case 'number':
        return typeof s.minimum === 'number' ? s.minimum : 0;
      case 'boolean':
        return true;
      case 'null':
        return null;
      default:
        return undefined;
    }
  }
}
