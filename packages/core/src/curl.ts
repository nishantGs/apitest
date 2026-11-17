import type { Body, HttpMethod, RequestDef, ResolvedRequest } from './types.js';
import { HTTP_METHODS } from './types.js';

/** Split a shell command line into arguments (handles quotes, escapes and line continuations). */
export function shellSplit(input: string): string[] {
  const args: string[] = [];
  let cur = '';
  let inToken = false;
  let i = 0;
  const s = input.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' '); // bash and cmd.exe continuations
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      inToken = true;
      const end = s.indexOf("'", i + 1);
      if (end === -1) throw new Error('Unclosed single quote');
      cur += s.slice(i + 1, end);
      i = end + 1;
    } else if (c === '$' && s[i + 1] === "'") {
      // ANSI-C quoting: $'...'
      inToken = true;
      i += 2;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === '\\' && i + 1 < s.length) {
          const n = s[i + 1];
          cur += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n;
          i += 2;
        } else cur += s[i++];
      }
      i++;
    } else if (c === '"') {
      inToken = true;
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) {
          cur += s[i + 1];
          i += 2;
        } else cur += s[i++];
      }
      if (i >= s.length) throw new Error('Unclosed double quote');
      i++;
    } else if (c === '\\' && i + 1 < s.length) {
      inToken = true;
      cur += s[i + 1];
      i += 2;
    } else if (/\s/.test(c)) {
      if (inToken) args.push(cur);
      cur = '';
      inToken = false;
      i++;
    } else {
      inToken = true;
      cur += c;
      i++;
    }
  }
  if (inToken) args.push(cur);
  return args;
}

const VALUE_FLAGS: Record<string, string> = {
  '-X': 'request', '--request': 'request',
  '-H': 'header', '--header': 'header',
  '-d': 'data', '--data': 'data', '--data-raw': 'data', '--data-binary': 'data', '--data-ascii': 'data',
  '--data-urlencode': 'data-urlencode',
  '--json': 'json',
  '-F': 'form', '--form': 'form', '--form-string': 'form',
  '-u': 'user', '--user': 'user',
  '-A': 'user-agent', '--user-agent': 'user-agent',
  '-b': 'cookie', '--cookie': 'cookie',
  '-e': 'referer', '--referer': 'referer',
  '--url': 'url',
  // Value flags we accept but ignore
  '-o': 'ignore', '--output': 'ignore', '-m': 'ignore', '--max-time': 'ignore', '--connect-timeout': 'ignore',
  '-w': 'ignore', '--write-out': 'ignore', '--retry': 'ignore', '-x': 'ignore', '--proxy': 'ignore',
  '-c': 'ignore', '--cookie-jar': 'ignore', '--cacert': 'ignore', '--cert': 'ignore', '--key': 'ignore',
};

/** Parse a cURL command into a request definition. */
export function parseCurl(command: string, name = 'Imported request'): RequestDef {
  const args = shellSplit(command.trim());
  if (args[0] === 'curl' || args[0]?.endsWith('/curl') || args[0] === 'curl.exe') args.shift();

  let method: string | undefined;
  let url: string | undefined;
  let getMode = false;
  let head = false;
  const headers: Record<string, string> = {};
  const data: string[] = [];
  const formFields: Record<string, string> = {};
  const formFiles: Record<string, string> = {};
  let user: string | undefined;
  let isJsonFlag = false;

  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    let value: string | undefined;

    // --flag=value
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    // -XPOST, -H'Accept: x'
    if (!arg.startsWith('--') && arg.startsWith('-') && arg.length > 2 && VALUE_FLAGS[arg.slice(0, 2)]) {
      value = arg.slice(2);
      arg = arg.slice(0, 2);
    }

    const kind = VALUE_FLAGS[arg];
    if (kind) {
      if (value === undefined) value = args[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      switch (kind) {
        case 'request': method = value.toUpperCase(); break;
        case 'header': {
          const idx = value.indexOf(':');
          if (idx > 0) headers[value.slice(0, idx).trim()] = value.slice(idx + 1).trim();
          break;
        }
        case 'data': data.push(value); break;
        case 'data-urlencode': {
          const eq = value.indexOf('=');
          data.push(eq >= 0 ? `${value.slice(0, eq)}=${encodeURIComponent(value.slice(eq + 1))}` : encodeURIComponent(value));
          break;
        }
        case 'json': data.push(value); isJsonFlag = true; break;
        case 'form': {
          const eq = value.indexOf('=');
          if (eq > 0) {
            const k = value.slice(0, eq);
            const v = value.slice(eq + 1);
            if (v.startsWith('@')) formFiles[k] = v.slice(1).split(';')[0];
            else formFields[k] = v;
          }
          break;
        }
        case 'user': user = value; break;
        case 'user-agent': headers['User-Agent'] = value; break;
        case 'cookie': headers['Cookie'] = value; break;
        case 'referer': headers['Referer'] = value; break;
        case 'url': url = value; break;
      }
      continue;
    }

    if (arg === '-G' || arg === '--get') getMode = true;
    else if (arg === '-I' || arg === '--head') head = true;
    else if (arg.startsWith('-')) continue; // boolean flags like -s, -L, -k, --compressed
    else if (!url) url = arg;
  }

  if (!url) throw new Error('No URL found in cURL command');

  if (isJsonFlag) {
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'accept')) headers['Accept'] = 'application/json';
  }

  // Split query string into params
  const params: Record<string, string> = {};
  try {
    const u = new URL(url.includes('://') ? url : `http://${url}`);
    u.searchParams.forEach((v, k) => (params[k] = v));
    u.search = '';
    url = url.includes('://') ? u.toString() : u.toString().replace(/^http:\/\//, '');
  } catch {
    /* keep as-is if it is not a valid URL (e.g. contains {{vars}}) */
  }

  const rawData = data.join('&');
  if (getMode && rawData) {
    new URLSearchParams(rawData).forEach((v, k) => (params[k] = v));
  }

  let body: Body | undefined;
  const hasForm = Object.keys(formFields).length + Object.keys(formFiles).length > 0;
  const ctKey = Object.keys(headers).find((h) => h.toLowerCase() === 'content-type');
  const ct = ctKey ? headers[ctKey].toLowerCase() : '';
  if (hasForm) {
    body = { type: 'multipart', fields: formFields, files: Object.keys(formFiles).length ? formFiles : undefined };
    if (ctKey) delete headers[ctKey];
  } else if (rawData && !getMode) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined && (ct === '' || ct.includes('json'))) {
      body = { type: 'json', content: parsed };
      if (ctKey && ct === 'application/json') delete headers[ctKey];
    } else if ((ct === '' || ct.includes('x-www-form-urlencoded')) && /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(rawData)) {
      const fields: Record<string, string> = {};
      new URLSearchParams(rawData).forEach((v, k) => (fields[k] = v));
      body = { type: 'form', fields };
      if (ctKey) delete headers[ctKey];
    } else {
      body = { type: 'text', content: rawData, contentType: ctKey ? headers[ctKey] : undefined };
      if (ctKey) delete headers[ctKey];
    }
  }

  const finalMethod = (method ?? (head ? 'HEAD' : body && !getMode ? 'POST' : 'GET')) as HttpMethod;
  if (!HTTP_METHODS.includes(finalMethod)) throw new Error(`Unsupported method "${finalMethod}"`);

  const def: RequestDef = { name, method: finalMethod, url };
  if (Object.keys(params).length) def.params = params;
  if (Object.keys(headers).length) def.headers = headers;
  if (body) def.body = body;
  if (user !== undefined) {
    const idx = user.indexOf(':');
    def.auth = idx >= 0
      ? { type: 'basic', username: user.slice(0, idx), password: user.slice(idx + 1) }
      : { type: 'basic', username: user, password: '' };
  }
  return def;
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Turn a resolved (already sent) request back into a cURL command. */
export function toCurl(req: ResolvedRequest): string {
  const first = ['curl'];
  if (req.method !== 'GET') first.push('-X', req.method);
  first.push(shQuote(req.url));
  const lines = [first.join(' ')];
  for (const [k, v] of Object.entries(req.headers)) lines.push(`-H ${shQuote(`${k}: ${v}`)}`);
  if (req.bodyPreview) lines.push(`--data-raw ${shQuote(req.bodyPreview)}`);
  return lines.join(' \\\n  ');
}
