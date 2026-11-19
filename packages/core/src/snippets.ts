import { SNIPPET_LANGUAGES, type ResolvedRequest, type SnippetLanguage } from './types.js';

/*
 * Code that sends the same request from other tools and languages, built from
 * the request as it was sent (variables resolved). Callers pass a masked
 * request unless the user asks to see secret values.
 */

export { SNIPPET_LANGUAGES, type SnippetLanguage };

const SKIP_HEADERS = new Set(['content-length', 'host', 'connection']);
/** A JSON string literal: valid in JavaScript, Python, C# and Go alike. */
const q = (s: string) => JSON.stringify(s);
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const basename = (p: string) => p.split(/[\\/]/).pop() || p;

function headersOf(req: ResolvedRequest, dropContentType = false): [string, string][] {
  return Object.entries(req.headers).filter(([k]) => !SKIP_HEADERS.has(k.toLowerCase()) && !(dropContentType && k.toLowerCase() === 'content-type'));
}

const contentType = (req: ResolvedRequest) => Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1];

/** The body to send, as one of: none, text, form fields, multipart. */
function bodyOf(req: ResolvedRequest): ResolvedRequest['body'] | undefined {
  if (req.body) return req.body;
  return req.bodyPreview ? { type: 'text', text: req.bodyPreview } : undefined;
}

export function toSnippet(req: ResolvedRequest, lang: SnippetLanguage): string {
  switch (lang) {
    case 'curl':
      return curlSnippet(req);
    case 'js-fetch':
      return fetchSnippet(req);
    case 'python-requests':
      return pythonSnippet(req);
    case 'csharp-httpclient':
      return csharpSnippet(req);
    case 'go-nethttp':
      return goSnippet(req);
  }
}

export function curlSnippet(req: ResolvedRequest): string {
  const body = bodyOf(req);
  const first = ['curl'];
  if (req.method !== 'GET') first.push('-X', req.method);
  first.push(shq(req.url));
  const lines = [first.join(' ')];
  for (const [k, v] of headersOf(req, body?.type === 'multipart')) lines.push(`-H ${shq(`${k}: ${v}`)}`);
  if (body?.type === 'text') lines.push(`--data-raw ${shq(body.text)}`);
  if (body?.type === 'form') for (const [k, v] of Object.entries(body.fields)) lines.push(`--data-urlencode ${shq(`${k}=${v}`)}`);
  if (body?.type === 'multipart') {
    for (const [k, v] of Object.entries(body.fields)) lines.push(`-F ${shq(`${k}=${v}`)}`);
    for (const [k, f] of Object.entries(body.files)) lines.push(`-F ${shq(`${k}=@${f}`)}`);
  }
  return lines.join(' \\\n  ');
}

function fetchSnippet(req: ResolvedRequest): string {
  const body = bodyOf(req);
  const out: string[] = [];
  if (body?.type === 'multipart' && Object.keys(body.files).length) out.push(`import { readFile } from 'node:fs/promises';`, '');
  if (body?.type === 'form') {
    out.push(`const body = new URLSearchParams({`, ...Object.entries(body.fields).map(([k, v]) => `  ${q(k)}: ${q(v)},`), `});`, '');
  }
  if (body?.type === 'multipart') {
    out.push(`const body = new FormData();`);
    for (const [k, v] of Object.entries(body.fields)) out.push(`body.append(${q(k)}, ${q(v)});`);
    for (const [k, f] of Object.entries(body.files)) out.push(`body.append(${q(k)}, new Blob([await readFile(${q(f)})]), ${q(basename(f))});`);
    out.push('');
  }
  const headers = headersOf(req, body?.type === 'multipart');
  out.push(`const response = await fetch(${q(req.url)}, {`, `  method: ${q(req.method)},`);
  if (headers.length) out.push(`  headers: {`, ...headers.map(([k, v]) => `    ${q(k)}: ${q(v)},`), `  },`);
  if (body?.type === 'text') out.push(`  body: ${q(body.text)},`);
  if (body?.type === 'form' || body?.type === 'multipart') out.push(`  body,`);
  out.push(`});`, '', `console.log(response.status, await response.text());`);
  return out.join('\n');
}

function pythonSnippet(req: ResolvedRequest): string {
  const body = bodyOf(req);
  const headers = headersOf(req, body?.type === 'multipart');
  const out = ['import requests', '', `url = ${q(req.url)}`];
  if (headers.length) out.push('headers = {', ...headers.map(([k, v]) => `    ${q(k)}: ${q(v)},`), '}');
  const args = ['url'];
  if (headers.length) args.push('headers=headers');
  if (body?.type === 'text') {
    out.push(`payload = ${q(body.text)}`);
    args.push('data=payload.encode("utf-8")');
  } else if (body?.type === 'form' || body?.type === 'multipart') {
    out.push('data = {', ...Object.entries(body.fields).map(([k, v]) => `    ${q(k)}: ${q(v)},`), '}');
    args.push('data=data');
    if (body.type === 'multipart' && Object.keys(body.files).length) {
      out.push('files = {', ...Object.entries(body.files).map(([k, f]) => `    ${q(k)}: open(${q(f)}, "rb"),`), '}');
      args.push('files=files');
    }
  }
  out.push('', `response = requests.request(${q(req.method)}, ${args.join(', ')})`, 'print(response.status_code)', 'print(response.text)');
  return out.join('\n');
}

function csharpSnippet(req: ResolvedRequest): string {
  const body = bodyOf(req);
  const ct = contentType(req);
  const out = [
    'using System.Net.Http.Headers;',
    'using System.Text;',
    '',
    'using var client = new HttpClient();',
    `var request = new HttpRequestMessage(new HttpMethod(${q(req.method)}), ${q(req.url)});`,
  ];
  // Content headers (Content-Type) belong on the content, the rest on the request.
  for (const [k, v] of headersOf(req, true)) out.push(`request.Headers.TryAddWithoutValidation(${q(k)}, ${q(v)});`);
  if (body?.type === 'text') {
    out.push(`request.Content = new StringContent(${q(body.text)}, Encoding.UTF8);`);
    if (ct) out.push(`request.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(${q(ct)});`);
  } else if (body?.type === 'form') {
    out.push('request.Content = new FormUrlEncodedContent(new Dictionary<string, string>', '{', ...Object.entries(body.fields).map(([k, v]) => `    [${q(k)}] = ${q(v)},`), '});');
  } else if (body?.type === 'multipart') {
    out.push('var form = new MultipartFormDataContent();');
    for (const [k, v] of Object.entries(body.fields)) out.push(`form.Add(new StringContent(${q(v)}), ${q(k)});`);
    for (const [k, f] of Object.entries(body.files)) out.push(`form.Add(new ByteArrayContent(File.ReadAllBytes(${q(f)})), ${q(k)}, ${q(basename(f))});`);
    out.push('request.Content = form;');
  }
  out.push('', 'var response = await client.SendAsync(request);', 'Console.WriteLine((int)response.StatusCode);', 'Console.WriteLine(await response.Content.ReadAsStringAsync());');
  return out.join('\n');
}

function goSnippet(req: ResolvedRequest): string {
  const body = bodyOf(req);
  const imports = new Set(['fmt', 'io', 'net/http']);
  const pre: string[] = [];
  let reader = 'nil';
  let multipartCt = false;
  if (body?.type === 'text') {
    imports.add('strings');
    reader = `strings.NewReader(${q(body.text)})`;
  } else if (body?.type === 'form') {
    imports.add('net/url').add('strings');
    pre.push('\tform := url.Values{}', ...Object.entries(body.fields).map(([k, v]) => `\tform.Set(${q(k)}, ${q(v)})`));
    reader = 'strings.NewReader(form.Encode())';
  } else if (body?.type === 'multipart') {
    imports.add('bytes').add('mime/multipart');
    pre.push('\tvar buf bytes.Buffer', '\tw := multipart.NewWriter(&buf)');
    for (const [k, v] of Object.entries(body.fields)) pre.push(`\tw.WriteField(${q(k)}, ${q(v)})`);
    for (const [k, f] of Object.entries(body.files)) {
      imports.add('os');
      pre.push(
        `\tif data, err := os.ReadFile(${q(f)}); err == nil {`,
        `\t\tpart, _ := w.CreateFormFile(${q(k)}, ${q(basename(f))})`,
        '\t\tpart.Write(data)',
        '\t} else {',
        '\t\tpanic(err)',
        '\t}',
      );
    }
    pre.push('\tw.Close()');
    reader = '&buf';
    multipartCt = true;
  }
  const headers = headersOf(req, body?.type === 'multipart');
  if (body?.type === 'form' && !contentType(req)) headers.push(['Content-Type', 'application/x-www-form-urlencoded']);
  const lines = [
    'package main',
    '',
    'import (',
    ...[...imports].sort().map((i) => `\t${q(i)}`),
    ')',
    '',
    'func main() {',
    ...pre,
    `\treq, err := http.NewRequest(${q(req.method)}, ${q(req.url)}, ${reader})`,
    '\tif err != nil {',
    '\t\tpanic(err)',
    '\t}',
    ...headers.map(([k, v]) => `\treq.Header.Set(${q(k)}, ${q(v)})`),
    ...(multipartCt ? ['\treq.Header.Set("Content-Type", w.FormDataContentType())'] : []),
    '\tres, err := http.DefaultClient.Do(req)',
    '\tif err != nil {',
    '\t\tpanic(err)',
    '\t}',
    '\tdefer res.Body.Close()',
    '\tdata, _ := io.ReadAll(res.Body)',
    '\tfmt.Println(res.StatusCode, string(data))',
    '}',
  ];
  return lines.join('\n');
}
