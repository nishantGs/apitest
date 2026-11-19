import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RequestResult } from '@apitest/core';
import type { HistoryEntry } from '../shared/ipc';

// The history store uses Electron's user-data folder; point it at a temp dir.
let userData = mkdtempSync(path.join(tmpdir(), 'apitest-history-'));
vi.mock('electron', () => ({ app: { getPath: () => userData } }));

const { addHistory, getHistoryEntry, listHistory, readHistoryBody, HISTORY_LIMIT, HISTORY_MAX_BODY } = await import('./store');

function entry(id: string, body: string, extra: Partial<RequestResult['response']> = {}): HistoryEntry {
  const result: RequestResult = {
    name: 'Login',
    request: { method: 'POST', url: 'http://x.test/login?key=hunter22', headers: { Authorization: 'Bearer hunter22' } },
    response: { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body, sizeBytes: body.length, timeMs: 5, ...extra },
    assertions: [],
    extracted: {},
    unresolved: [],
    passed: true,
  };
  return { id, at: new Date().toISOString(), root: 'C:/c', def: { name: 'Login', method: 'POST', url: '{{u}}' }, result };
}

beforeEach(() => {
  userData = mkdtempSync(path.join(tmpdir(), 'apitest-history-'));
});

describe('history store', () => {
  it('keeps bodies out of the index and masks secrets everywhere', async () => {
    await addHistory(entry('a', '{"token":"hunter22","ok":true}'), ['hunter22']);
    const [indexed] = await listHistory();
    expect(indexed.result.response?.body).toBe('');
    expect(indexed.bodyStored).toBe(true);
    expect(JSON.stringify(indexed)).not.toContain('hunter22');

    const full = await getHistoryEntry('a');
    expect(full?.result.response?.json).toEqual({ token: '****', ok: true });
  });

  it('stores binary bodies byte for byte', async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xe2, 0xe3, 0xcf, 0xd3, 0x00, 0xff]);
    await addHistory(entry('pdf', '', { binary: true, headers: { 'content-type': 'application/pdf' } }), [], bytes);
    expect(Buffer.from((await readHistoryBody('pdf'))!).equals(Buffer.from(bytes))).toBe(true);
  });

  it('truncates bodies over 5 MB', async () => {
    await addHistory(entry('big', 'x'.repeat(HISTORY_MAX_BODY + 1000)), []);
    expect((await readHistoryBody('big'))!.length).toBe(HISTORY_MAX_BODY);
    const full = await getHistoryEntry('big');
    expect(full?.truncated).toBe(true);
    expect(full?.result.response?.body.endsWith('(truncated in history at 5 MB)')).toBe(true);
  });

  it(`keeps the last ${HISTORY_LIMIT} sends and deletes the bodies of older ones`, async () => {
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) await addHistory(entry(`e${i}`, `{"n":${i}}`), []);
    const list = await listHistory();
    expect(list).toHaveLength(HISTORY_LIMIT);
    expect(list[0].id).toBe(`e${HISTORY_LIMIT + 4}`); // newest first
    expect(list.at(-1)!.id).toBe('e5');
    const bodies = await readdir(path.join(userData, 'history'));
    expect(bodies).toHaveLength(HISTORY_LIMIT);
    expect(bodies).not.toContain('e0.body');
  }, 60_000);
});
