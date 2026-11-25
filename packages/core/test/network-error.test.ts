import { describe, expect, it } from 'vitest';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { SyncClient, SyncError, isNetworkError } from '../src/sync/client.js';

/** A port nothing listens on: taken, then freed. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('isNetworkError', () => {
  it('a refused connection to localhost (an AggregateError with an empty message) counts', async () => {
    const port = await closedPort();
    const err = await new SyncClient(`http://localhost:${port}`).health().catch((e: unknown) => e);
    expect(isNetworkError(err)).toBe(true);
  });

  it('an answer from the server does not, nor does an ordinary error', () => {
    expect(isNetworkError(new SyncError(500, 'Something went wrong on the server'))).toBe(false);
    expect(isNetworkError(new Error('Enter a valid email address'))).toBe(false);
    expect(isNetworkError(Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }))).toBe(true);
  });
});
