import { afterEach, describe, expect, it } from 'vitest';
import { LOCK_MS, Locks } from '../src/locks.js';

describe('edit locks', () => {
  let now = 1_000_000;
  const events: { itemId: string; holder: { name: string } | null }[] = [];
  let locks: Locks;
  const make = () => {
    events.length = 0;
    locks = new Locks((l) => events.push({ itemId: l.itemId, holder: l.holder }), () => now);
    return locks;
  };
  afterEach(() => locks?.close());
  const ada = { userId: 'u-ada', name: 'Ada' };
  const bob = { userId: 'u-bob', name: 'Bob' };
  const connA = {};
  const connB = {};

  it('one holder at a time; renewing keeps it; the same person in another window takes it over', () => {
    make();
    expect(locks.acquire(connA, 'w', 'c', 'i', ada)).toMatchObject({ ok: true });
    expect(locks.acquire(connB, 'w', 'c', 'i', bob)).toEqual({ ok: false, holder: ada });
    now += LOCK_MS - 1000;
    expect(locks.acquire(connA, 'w', 'c', 'i', ada)).toEqual({ ok: true, expiresAt: now + LOCK_MS });
    const connA2 = {};
    expect(locks.acquire(connA2, 'w', 'c', 'i', ada)).toMatchObject({ ok: true });
    locks.releaseOwner(connA); // the first window closes: the lock moved to the second, so it stays
    expect(locks.heldByOthers('w', 'c', ['i'], bob.userId)?.holder).toEqual(ada);
    expect(events).toEqual([{ itemId: 'i', holder: ada }]);
  });

  it('expires without renewal, and only the holder can release it', () => {
    make();
    locks.acquire(connA, 'w', 'c', 'i', ada);
    locks.release(bob.userId, 'w', 'c', 'i');
    expect(locks.heldByOthers('w', 'c', ['i'], bob.userId)).toBeDefined();
    now += LOCK_MS + 1;
    expect(locks.heldByOthers('w', 'c', ['i'], bob.userId)).toBeUndefined();
    expect(events.at(-1)).toEqual({ itemId: 'i', holder: null });
    expect(locks.acquire(connB, 'w', 'c', 'i', bob)).toMatchObject({ ok: true });
  });

  it('a person removed from a workspace loses their locks there, not elsewhere', () => {
    make();
    locks.acquire(connA, 'w1', 'c', 'i', ada);
    locks.acquire(connA, 'w2', 'c', 'i', ada);
    locks.releaseUser('w1', ada.userId);
    expect(locks.inWorkspace('w1')).toEqual([]);
    expect(locks.inWorkspace('w2')).toHaveLength(1);
  });
});
