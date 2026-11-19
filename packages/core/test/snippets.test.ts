import { describe, expect, it } from 'vitest';
import { SNIPPET_LANGUAGES, toSnippet } from '../src/snippets.js';
import { parseCurl, shellSplit, toCurl } from '../src/curl.js';
import type { ResolvedRequest } from '../src/types.js';

const json: ResolvedRequest = {
  method: 'POST',
  url: 'https://api.example.com/users?notify=true',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ****', 'X-Note': `it's "quoted"` },
  bodyPreview: '{\n  "name": "Ram"\n}',
  body: { type: 'text', text: '{\n  "name": "Ram"\n}' },
};
const form: ResolvedRequest = {
  method: 'POST',
  url: 'https://api.example.com/login',
  headers: {},
  body: { type: 'form', fields: { user: 'admin', 'pass word': 'a&b' } },
};
const multipart: ResolvedRequest = {
  method: 'PUT',
  url: 'https://api.example.com/avatar',
  headers: { 'X-Id': '7' },
  body: { type: 'multipart', fields: { caption: 'me' }, files: { file: 'files/logo.png' } },
};

/** Compiles generated JavaScript (top-level await and the import line handled). */
const compiles = (code: string) => () => new Function(`return (async () => {\n${code.replace(/^import .*$/m, 'const readFile = async () => new Uint8Array();')}\n});`);

describe('code snippets', () => {
  it('generates every language for every body kind', () => {
    for (const req of [json, form, multipart, { method: 'GET', url: 'https://x.test/', headers: {} } as ResolvedRequest]) {
      for (const { id } of SNIPPET_LANGUAGES) {
        const code = toSnippet(req, id);
        expect(code.length, `${id} ${req.method}`).toBeGreaterThan(20);
        expect(code, id).toContain(id === 'curl' ? req.url.replace('?', '?') : JSON.stringify(req.url));
      }
    }
  });

  it('writes valid JavaScript', () => {
    for (const req of [json, form, multipart]) expect(compiles(toSnippet(req, 'js-fetch'))).not.toThrow();
    const code = toSnippet(json, 'js-fetch');
    expect(code).toContain('"X-Note": "it\'s \\"quoted\\""');
    expect(code).toContain('body: "{\\n  \\"name\\": \\"Ram\\"\\n}"');
  });

  it('cURL round-trips through the importer', () => {
    const back = parseCurl(toCurl(json));
    // The importer moves the query into params (and a JSON body implies its Content-Type).
    expect(back).toMatchObject({ method: 'POST', url: 'https://api.example.com/users', params: { notify: 'true' } });
    expect(back.headers).toMatchObject({ Authorization: 'Bearer ****', 'X-Note': `it's "quoted"` });
    expect(back.body).toEqual({ type: 'json', content: { name: 'Ram' } });
  });

  it('uses -F for multipart and --data-urlencode for forms (not a text preview)', () => {
    const mp = shellSplit(toCurl(multipart).replace(/\\\n/g, ' '));
    expect(mp).toContain('caption=me');
    expect(mp).toContain('file=@files/logo.png');
    expect(mp.filter((a) => a === '-F')).toHaveLength(2);
    expect(shellSplit(toCurl(form).replace(/\\\n/g, ' '))).toEqual(['curl', '-X', 'POST', 'https://api.example.com/login', '--data-urlencode', 'user=admin', '--data-urlencode', 'pass word=a&b']);
  });

  it('puts things where each library expects them', () => {
    const py = toSnippet(multipart, 'python-requests');
    expect(py).toContain('files = {\n    "file": open("files/logo.png", "rb"),\n}');
    expect(py).toContain('response = requests.request("PUT", url, headers=headers, data=data, files=files)');

    const cs = toSnippet(json, 'csharp-httpclient');
    // Content-Type goes on the content, not the request headers.
    expect(cs).toContain('request.Content.Headers.ContentType = MediaTypeHeaderValue.Parse("application/json");');
    expect(cs).not.toContain('TryAddWithoutValidation("Content-Type"');

    const go = toSnippet(multipart, 'go-nethttp');
    expect(go).toMatch(/import \(\n\t"bytes"\n\t"fmt"\n\t"io"\n\t"mime\/multipart"\n\t"net\/http"\n\t"os"\n\)/);
    expect(go).toContain('req.Header.Set("Content-Type", w.FormDataContentType())');
    expect(toSnippet(form, 'go-nethttp')).toContain('req.Header.Set("Content-Type", "application/x-www-form-urlencoded")');
  });
});
