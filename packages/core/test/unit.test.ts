import { describe, expect, it } from 'vitest';
import { queryPath } from '../src/jsonpath.js';
import { VariableScope, resolveDeep, resolveString, maskSecrets, formatDate } from '../src/variables.js';
import { evaluateAssertion, parseAssertions, serializeAssertions, extractValue } from '../src/assertions.js';
import { parseCurl, shellSplit, toCurl } from '../src/curl.js';
import { normalizeRequest, serializeRequest } from '../src/collection.js';
import { toJUnit } from '../src/reporters.js';
import type { HttpResponse, RunSummary } from '../src/types.js';
import YAML from 'yaml';

const res = (over: Partial<HttpResponse> = {}): HttpResponse => {
  const json = over.json ?? { id: 7, name: 'Ram', tags: ['a', 'b'], items: [{ id: 1 }, { id: 2 }], nested: { 'a b': true } };
  return {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-count': '5' },
    body: JSON.stringify(json),
    json,
    sizeBytes: 10,
    timeMs: 120,
    ...over,
  };
};

describe('jsonpath', () => {
  const data = { a: { b: [10, 20, 30] }, list: [{ id: 1 }, { id: 2 }], 'odd key': 'x', z: null };
  it('reads properties, indexes, quoted keys and length', () => {
    expect(queryPath(data, '$.a.b[1]').value).toBe(20);
    expect(queryPath(data, '$.a.b[-1]').value).toBe(30);
    expect(queryPath(data, "$['odd key']").value).toBe('x');
    expect(queryPath(data, '$.a.b.length').value).toBe(3);
    expect(queryPath(data, '$').value).toBe(data);
  });
  it('supports wildcards', () => {
    expect(queryPath(data, '$.list[*].id').value).toEqual([1, 2]);
    expect(queryPath(data, '$.list.*.id').value).toEqual([1, 2]);
  });
  it('distinguishes missing from null', () => {
    expect(queryPath(data, '$.z')).toEqual({ found: true, value: null });
    expect(queryPath(data, '$.missing.deep')).toEqual({ found: false, value: undefined });
    expect(queryPath(data, '$.a.b[9]').found).toBe(false);
  });
  it('rejects bad paths', () => {
    expect(() => queryPath(data, 'a.b')).toThrow(/start with \$/);
  });
});

describe('variables', () => {
  it('resolves by priority and leaves unknown vars', () => {
    const scope = new VariableScope({}, { a: 'override' }, { a: 'env', b: 'env-b' }, { c: 'global' });
    const unresolved = new Set<string>();
    expect(resolveString('{{a}}-{{ b }}-{{c}}-{{nope}}', { scope, unresolved })).toBe('override-env-b-global-{{nope}}');
    expect([...unresolved]).toEqual(['nope']);
  });
  it('runtime layer wins and supports nested references', () => {
    const scope = new VariableScope({}, { host: 'api.test', url: 'https://{{host}}/v1' });
    scope.set('host', 'runtime.test');
    expect(resolveString('{{url}}', { scope })).toBe('https://runtime.test/v1');
  });
  it('does not loop forever on cycles', () => {
    const scope = new VariableScope({}, { a: '{{b}}', b: '{{a}}' });
    expect(() => resolveString('{{a}}', { scope })).not.toThrow();
  });
  it('handles dynamic vars and OS env', () => {
    process.env.APITEST_TEST_VAR = 'from-os';
    const scope = new VariableScope({});
    expect(resolveString('{{$uuid}}', { scope })).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveString('{{$env.APITEST_TEST_VAR}}', { scope })).toBe('from-os');
  });
  it('handles $randomEmail, $randomString and $date', () => {
    const scope = new VariableScope({});
    expect(resolveString('{{$randomEmail}}', { scope })).toMatch(/^user\.[a-z0-9]{8}@example\.com$/);
    expect(resolveString('{{$randomString}}', { scope })).toMatch(/^[a-z0-9]{12}$/);
    expect(resolveString('{{$randomString}}', { scope })).not.toBe(resolveString('{{$randomString}}', { scope }));
    expect(resolveString('{{$date:YYYY-MM-DD}}', { scope })).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatDate(new Date(2026, 0, 5, 9, 7, 3), 'DD/MM/YYYY HH:mm:ss')).toBe('05/01/2026 09:07:03');
  });
  it('resolves deeply and stringifies non-strings', () => {
    const scope = new VariableScope({ id: 5 });
    expect(resolveDeep({ x: ['{{id}}'], '{{id}}': 1 }, { scope })).toEqual({ x: ['5'], 5: 1 });
  });
  it('masks secrets', () => {
    expect(maskSecrets('token=abc123 again abc123', ['abc123'])).toBe('token=**** again ****');
  });
});

describe('assertions', () => {
  it('parses shorthand forms', () => {
    const parsed = parseAssertions([
      { status: 201 },
      { status: { in: [200, 201] } },
      { responseTime: { lt: 500 } },
      { header: 'content-type', contains: 'json' },
      { jsonpath: '$.id' },
      { jsonpath: '$.name', equals: 'Ram', type: 'string' },
    ]);
    expect(parsed).toHaveLength(7);
    expect(parsed[0]).toEqual({ target: 'status', op: 'equals', expected: 201 });
    expect(parsed[4]).toEqual({ target: 'jsonpath', path: '$.id', op: 'exists', expected: true });
  });
  it('round-trips through serialize', () => {
    const raw = [{ status: 201 }, { jsonpath: '$.id' }, { header: 'x', equals: '1' }, { responseTime: { lt: 5 } }];
    expect(serializeAssertions(parseAssertions(raw))).toEqual(raw);
  });
  it('rejects unknown operators and ambiguous entries', () => {
    expect(() => parseAssertions([{ status: { bigger: 1 } }])).toThrow(/unknown operator/);
    expect(() => parseAssertions([{ status: 1, body: 'x' }])).toThrow(/exactly one/);
  });
  it('evaluates all operators', () => {
    const r = res();
    const cases: [unknown, boolean][] = [
      [{ status: 200 }, true],
      [{ status: '200' }, true],
      [{ status: 404 }, false],
      [{ status: { in: [200, 204] } }, true],
      [{ responseTime: { lt: 100 } }, false],
      [{ responseTime: { lte: 120 } }, true],
      [{ header: 'Content-Type', contains: 'json' }, true],
      [{ header: 'x-count', equals: 5 }, true],
      [{ header: 'x-count', gt: 4 }, true],
      [{ header: 'missing', exists: false }, true],
      [{ jsonpath: '$.id', equals: 7 }, true],
      [{ jsonpath: '$.id', notEquals: 8 }, true],
      [{ jsonpath: '$.tags', contains: 'b' }, true],
      [{ jsonpath: '$.tags', notContains: 'z' }, true],
      [{ jsonpath: '$.tags', type: 'array' }, true],
      [{ jsonpath: '$.items[*].id', contains: 2 }, true],
      [{ jsonpath: "$.nested['a b']", equals: true }, true],
      [{ jsonpath: '$.name', matches: '^R' }, true],
      [{ jsonpath: '$.nope', equals: undefined }, false],
      [{ body: { contains: '"Ram"' } }, true],
    ];
    for (const [raw, expected] of cases) {
      const [a] = parseAssertions([raw]);
      expect(evaluateAssertion(a, r).passed, JSON.stringify(raw)).toBe(expected);
    }
  });
  it('writes useful failure messages', () => {
    const [a] = parseAssertions([{ status: 201 }]);
    expect(evaluateAssertion(a, res()).message).toBe('status equals 201, but got 200');
    const [b] = parseAssertions([{ jsonpath: '$.x', equals: 1 }]);
    expect(evaluateAssertion(b, res()).message).toMatch(/not found/);
  });
  it('jsonpath assertions fail cleanly on non-JSON bodies', () => {
    const [a] = parseAssertions([{ jsonpath: '$.id' }]);
    expect(evaluateAssertion(a, res({ json: undefined, body: '<html>' })).passed).toBe(false);
  });
  it('extracts values', () => {
    const r = res({ headers: { location: '/users/7' } });
    expect(extractValue('$.id', r)).toBe(7);
    expect(extractValue('header:Location', r)).toBe('/users/7');
    expect(extractValue('status', r)).toBe(200);
    expect(() => extractValue('id', r)).toThrow(/Invalid extract/);
  });
});

describe('curl import', () => {
  it('splits shell arguments', () => {
    expect(shellSplit(`curl -H 'A: b c' "x\\"y" a\\ b \\\n --data $'l1\\nl2'`)).toEqual([
      'curl', '-H', 'A: b c', 'x"y', 'a b', '--data', 'l1\nl2',
    ]);
  });
  it('parses a JSON POST', () => {
    const def = parseCurl(
      `curl -X POST 'https://api.example.com/users?page=2' -H 'Content-Type: application/json' -H 'X-Trace: 1' --data-raw '{"name":"Ram"}'`,
    );
    expect(def.method).toBe('POST');
    expect(def.url).toBe('https://api.example.com/users');
    expect(def.params).toEqual({ page: '2' });
    expect(def.headers).toEqual({ 'X-Trace': '1' });
    expect(def.body).toEqual({ type: 'json', content: { name: 'Ram' } });
  });
  it('infers POST, form bodies, basic auth and multipart', () => {
    const form = parseCurl(`curl https://x.io/login -d 'user=a' -d 'pass=b c' -u admin:pw -sSL --compressed`);
    expect(form.method).toBe('POST');
    expect(form.body).toEqual({ type: 'form', fields: { user: 'a', pass: 'b c' } });
    expect(form.auth).toEqual({ type: 'basic', username: 'admin', password: 'pw' });

    const mp = parseCurl(`curl -F 'title=Hi' -F 'file=@./photo.png;type=image/png' https://x.io/upload`);
    expect(mp.body).toEqual({ type: 'multipart', fields: { title: 'Hi' }, files: { file: './photo.png' } });
  });
  it('handles -G, attached values and --json', () => {
    const g = parseCurl(`curl -G https://x.io/search --data-urlencode 'q=hello world'`);
    expect(g.method).toBe('GET');
    expect(g.params).toEqual({ q: 'hello world' });
    const j = parseCurl(`curl -XPUT https://x.io/a --json '{"a":1}'`);
    expect(j.method).toBe('PUT');
    expect(j.body).toEqual({ type: 'json', content: { a: 1 } });
  });
  it('exports to curl', () => {
    const out = toCurl({ method: 'POST', url: 'https://x.io', headers: { A: "it's" }, bodyPreview: '{}' });
    expect(out).toContain(`-H 'A: it'\\''s'`);
    expect(shellSplit(out.replace(/\\\n/g, ' '))).toEqual(['curl', '-X', 'POST', 'https://x.io', '-H', "A: it's", '--data-raw', '{}']);
  });
});

describe('request files: M5 and M6 fields', () => {
  it('round-trips OAuth2 auth, options and scripts through YAML', () => {
    const def = normalizeRequest({
      name: 'Pay',
      method: 'POST',
      url: '{{baseUrl}}/pay',
      auth: { type: 'oauth2', grant: 'authorization_code', tokenUrl: 't', clientId: 'c', authUrl: 'a', redirectUri: 'r', scope: 'pay', pkce: false, clientAuth: 'body' },
      options: { cookies: false, verifyTls: false, unknown: 1 },
      scripts: { pre: "at.request.headers['X'] = '1';\n", post: { file: 'scripts/check.js' } },
    });
    expect(def.auth).toEqual({ type: 'oauth2', grant: 'authorization_code', tokenUrl: 't', clientId: 'c', authUrl: 'a', redirectUri: 'r', scope: 'pay', pkce: false, clientAuth: 'body' });
    expect(def.options).toEqual({ cookies: false, verifyTls: false });
    expect(normalizeRequest(YAML.parse(serializeRequest(def)))).toEqual(def);
    expect(serializeRequest(def)).toContain('scripts:\n  pre: |\n    at.request.headers');
  });

  it('rejects scripts that are neither text nor a file', () => {
    expect(() => normalizeRequest({ url: 'x', scripts: { pre: 42 } })).toThrow(/scripts.pre/);
  });
});

describe('request files', () => {
  it('normalizes and serializes a request', () => {
    const raw = YAML.parse(`
name: Create
method: post
url: "{{baseUrl}}/users"
headers: { X-Num: 5 }
body: { type: json, content: { a: 1 } }
assert:
  - status: 201
  - jsonpath: $.id
extract: { userId: $.id }
`);
    const def = normalizeRequest(raw);
    expect(def.method).toBe('POST');
    expect(def.headers).toEqual({ 'X-Num': '5' });
    expect(def.assert).toHaveLength(2);
    expect(normalizeRequest(YAML.parse(serializeRequest(def)))).toEqual(def);
  });
  it('gives clear validation errors', () => {
    expect(() => normalizeRequest({ method: 'GET' })).toThrow(/url/);
    expect(() => normalizeRequest({ method: 'FETCH', url: 'x' })).toThrow(/Unsupported method/);
    expect(() => normalizeRequest({ url: 'x', body: { type: 'xml' } })).toThrow(/body type/);
    expect(() => normalizeRequest({ url: 'x', auth: { type: 'oauth' } })).toThrow(/auth type/);
  });
});

describe('reporters', () => {
  it('produces escaped JUnit XML with masked secrets', () => {
    const summary: RunSummary = {
      collection: 'C & D',
      startedAt: new Date(0).toISOString(),
      durationMs: 10,
      passed: false,
      totals: { requests: 1, failedRequests: 1, assertions: 1, failedAssertions: 1 },
      results: [
        {
          path: 'a/b.yaml',
          name: 'Req <1>',
          request: { method: 'GET', url: 'http://x?key=SECRET1', headers: {} },
          response: res({ status: 500, statusText: 'Err' }),
          assertions: [{ assertion: { target: 'status', op: 'equals', expected: 200 }, passed: false, actual: 500, message: 'status equals 200, but got 500' }],
          extracted: {},
          unresolved: [],
          passed: false,
        },
      ],
    };
    const xml = toJUnit(summary, ['SECRET1']);
    expect(xml).toContain('name="C &amp; D"');
    expect(xml).toContain('name="Req &lt;1&gt;"');
    expect(xml).toContain('classname="a.b"');
    expect(xml).toContain('<failure message="status equals 200, but got 500">');
    expect(xml).not.toContain('SECRET1');
  });
});
