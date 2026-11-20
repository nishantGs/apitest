import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { invitationToken, readSyncLink, removeSyncLink, serverFromInvitationLink, syncLinkPath, writeSyncLink } from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('invitation links', () => {
  it('takes the token from a link or a bare token', () => {
    expect(invitationToken('https://apitest.example.com/invite/AbC_123-x')).toBe('AbC_123-x');
    expect(invitationToken('  http://10.0.0.5:3000/invite/tok/ ')).toBe('tok');
    expect(invitationToken('https://h/prefix/invite/tok?utm=1')).toBe('tok');
    expect(invitationToken('AbC_123-x')).toBe('AbC_123-x');
    expect(() => invitationToken('https://example.com/not-an-invite')).toThrow(/not an invitation link/);
  });

  it('finds the server in a link', () => {
    expect(serverFromInvitationLink('https://apitest.example.com/invite/tok')).toBe('https://apitest.example.com');
    expect(serverFromInvitationLink('http://10.0.0.5:3000/apitest/invite/tok')).toBe('http://10.0.0.5:3000/apitest');
    expect(serverFromInvitationLink('tok')).toBeUndefined();
  });
});

describe('sync link (.apitest/sync.json)', () => {
  it('round-trips, lives in .apitest/ (ignored by git) and can be removed', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'apitest-link-'));
    dirs.push(root);
    expect(await readSyncLink(root)).toBeUndefined();
    const link = {
      server: 'https://apitest.example.com/',
      workspaceId: '0190a5c4-0000-7000-8000-000000000001',
      workspaceName: 'QA',
      collectionId: '0190a5c4-0000-7000-8000-000000000002',
      version: 7,
      syncedAt: '2026-11-20T10:00:00.000Z',
    };
    await writeSyncLink(root, link);
    expect(await readSyncLink(root)).toEqual({ ...link, server: 'https://apitest.example.com' });
    expect(await readFile(path.join(root, '.apitest', '.gitignore'), 'utf8')).toMatch(/^\*$/m);
    await removeSyncLink(root);
    expect(existsSync(syncLinkPath(root))).toBe(false);
  });
});
