import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { cp, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error plain JS module without types
import { createDemoServer, demoPdf } from '../../../examples/demo-server.mjs';
import { flattenRequests, loadCollection } from '../src/collection.js';
import { runRequest } from '../src/runner.js';
import { VariableScope } from '../src/variables.js';
import { FileStore } from '../src/store/file-store.js';
import { uuidv7 } from '../src/ids.js';
import {
  contentDispositionFilename,
  extensionFor,
  isBinaryBody,
  responseFileName,
  saveResponseBodies,
} from '../src/response-files.js';
import type { SavedExample } from '../src/types.js';

let server: Server;
let baseUrl: string;
const pdf: Buffer = demoPdf();

beforeAll(async () => {
  server = createDemoServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const get = (p: string, name = 'Download') => runRequest({ name, method: 'GET', url: baseUrl + p }, { scope: new VariableScope({}) });

describe('binary responses', () => {
  it('keeps the exact bytes of a PDF and flags it as binary', async () => {
    const r = await get('/files/report.pdf');
    const res = r.response!;
    expect(res.binary).toBe(true);
    expect(res.body).toBe('');
    expect(res.sizeBytes).toBe(pdf.length);
    expect(Buffer.from(res.raw!).equals(pdf)).toBe(true);
  });

  it('never serializes the raw bytes (reports, history, IPC)', async () => {
    const r = await get('/files/report.pdf');
    expect(JSON.stringify(r)).not.toContain('"raw"');
    expect(structuredClone(r).response?.raw).toBeUndefined();
    expect(r.response?.raw).toBeDefined();
  });

  it('keeps text responses as text, with their bytes too', async () => {
    const r = await get('/echo');
    expect(r.response!.binary).toBeUndefined();
    expect(r.response!.json).toBeTruthy();
    expect(Buffer.from(r.response!.raw!).toString('utf8')).toBe(r.response!.body);
  });

  it('decides binary from the content type, then from the bytes', () => {
    const utf8 = Buffer.from('héllo');
    expect(isBinaryBody('application/json; charset=utf-8', utf8)).toBe(false);
    expect(isBinaryBody('image/png', utf8)).toBe(true);
    expect(isBinaryBody('application/octet-stream', utf8)).toBe(false); // valid UTF-8
    expect(isBinaryBody('application/octet-stream', Buffer.from([0xff, 0xfe, 0x00]))).toBe(true);
    expect(isBinaryBody(undefined, Buffer.from([0xc3, 0x28]))).toBe(true);
    expect(isBinaryBody('application/vnd.api+json', utf8)).toBe(false);
  });
});

describe('file names for response bodies', () => {
  it('uses Content-Disposition, safely', () => {
    expect(contentDispositionFilename({ 'content-disposition': 'attachment; filename="quarterly report.pdf"' })).toBe('quarterly report.pdf');
    expect(contentDispositionFilename({ 'Content-Disposition': "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf" })).toBe('résumé.pdf');
    expect(contentDispositionFilename({ 'content-disposition': 'attachment; filename=../../evil.exe' })).toBe('evil.exe');
    expect(contentDispositionFilename({ 'content-disposition': 'attachment; filename="a:b?.txt"' })).toBe('a_b_.txt');
    expect(contentDispositionFilename({ 'content-disposition': 'inline' })).toBeUndefined();
  });

  it('falls back to the request name and an extension for the content type', () => {
    expect(responseFileName('List users', { 'content-type': 'application/json' })).toBe('list-users.json');
    expect(responseFileName('Avatar', { 'content-type': 'image/png' })).toBe('avatar.png');
    expect(responseFileName('Blob', {}, true)).toBe('blob.bin');
    expect(extensionFor('application/problem+json')).toBe('.json');
  });

  it('saves every response of a run byte for byte (CLI --save-responses)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'apitest-bodies-'));
    const results = [await get('/files/report.pdf', 'Report'), await get('/echo', 'Echo')];
    const files = await saveResponseBodies(dir, results);
    expect(files.map((f) => path.basename(f))).toEqual(['01-quarterly report.pdf', '02-echo.json']);
    expect((await readFile(files[0])).equals(pdf)).toBe(true);
  });
});

describe('saved examples', () => {
  async function setup() {
    const root = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-ex-')), 'demo');
    await cp(path.resolve(import.meta.dirname, '../../../examples/demo-collection'), root, { recursive: true });
    const store = new FileStore();
    const col = await store.open(root);
    const login = flattenRequests(col.items)[0];
    return { root, store, requestId: login.request.id! };
  }

  const example = (over: Partial<SavedExample['response']> = {}, name = '200 OK'): SavedExample => ({
    id: uuidv7(),
    name,
    savedAt: '2026-11-18T10:00:00.000Z',
    request: { method: 'POST', url: 'http://x.test/auth/login', headers: { 'Content-Type': 'application/json' }, body: '{"username":"admin"}' },
    response: { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, timeMs: 12, body: '{"token":"abc"}', ...over },
  });

  it('round-trips a text example and lists it under its request', async () => {
    const { root, store, requestId } = await setup();
    const ex = example();
    const id = await store.saveExample(requestId, ex);
    expect(id).toBe(ex.id);
    expect(await store.getExample(requestId, id)).toEqual(ex);

    const col = await loadCollection(root);
    expect(flattenRequests(col.items)[0].examples).toEqual([{ id, name: '200 OK', status: 200, savedAt: ex.savedAt }]);
    // The .examples folder is not a folder of requests.
    expect(col.items.filter((i) => i.kind === 'folder').map((f) => f.name)).toEqual(['Users']);
  });

  it('stores large text bodies in a file and reads them back', async () => {
    const { store, requestId } = await setup();
    const big = JSON.stringify({ data: 'x'.repeat(300 * 1024) });
    const ex = example({ body: big }, 'Big');
    await store.saveExample(requestId, ex);
    const back = await store.getExample(requestId, ex.id);
    expect(back.response.bodyFile).toBe('big.body.json');
    expect(back.response.body).toBe(big);
  });

  it('stores a binary body byte for byte', async () => {
    const { root, store, requestId } = await setup();
    const ex = example({ headers: { 'content-type': 'application/pdf' }, body: '', binary: true }, 'Report');
    await store.saveExample(requestId, ex, { raw: pdf });
    expect(existsSync(path.join(root, '01-login.examples', 'report.body.pdf'))).toBe(true);
    expect(Buffer.from(await store.readExampleBody(requestId, ex.id)).equals(pdf)).toBe(true);
    expect((await store.getExample(requestId, ex.id)).response).toMatchObject({ binary: true, bodyFile: 'report.body.pdf' });

    // Replacing it with a text body removes the old body file.
    await store.saveExample(requestId, { ...ex, response: { ...ex.response, binary: false, headers: { 'content-type': 'text/plain' }, body: 'now text' } });
    expect(await readdir(path.join(root, '01-login.examples'))).toEqual(['report.yaml']);
    expect((await store.getExample(requestId, ex.id)).response.body).toBe('now text');

    await store.deleteExample(requestId, ex.id);
    expect(await readdir(path.join(root, '01-login.examples'))).toEqual([]);
  });
});
