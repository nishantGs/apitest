import { describe, expect, it } from 'vitest';
import { comparable, diffLines, sideBySide } from './diff';

/** Length of the longest common subsequence, by dynamic programming (the reference). */
function lcs(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return dp[a.length][b.length];
}

describe('diffLines', () => {
  it('handles empty and identical inputs', () => {
    expect(diffLines([], [])).toEqual([]);
    expect(diffLines(['a', 'b'], ['a', 'b']).every((o) => o.kind === 'same')).toBe(true);
    expect(diffLines([], ['x']).map((o) => o.kind)).toEqual(['added']);
    expect(diffLines(['x'], []).map((o) => o.kind)).toEqual(['removed']);
  });

  it('rebuilds both sides and is minimal (random inputs vs. an LCS reference)', () => {
    let seed = 42;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let t = 0; t < 300; t++) {
      const a = Array.from({ length: rand(12) }, () => 'abcd'[rand(4)]);
      const b = Array.from({ length: rand(12) }, () => 'abcd'[rand(4)]);
      const ops = diffLines(a, b);
      expect(ops.filter((o) => o.kind !== 'added').map((o) => o.line)).toEqual(a);
      expect(ops.filter((o) => o.kind !== 'removed').map((o) => o.line)).toEqual(b);
      expect(ops.filter((o) => o.kind === 'same').length).toBe(lcs(a, b));
    }
  });
});

describe('sideBySide', () => {
  it('pairs removed and added lines as changed, with line numbers', () => {
    const rows = sideBySide('a\nb\nc', 'a\nB\nc\nd');
    expect(rows).toEqual([
      { kind: 'same', left: 'a', right: 'a', leftNo: 1, rightNo: 1 },
      { kind: 'changed', left: 'b', right: 'B', leftNo: 2, rightNo: 2 },
      { kind: 'same', left: 'c', right: 'c', leftNo: 3, rightNo: 3 },
      { kind: 'added', left: undefined, right: 'd', leftNo: undefined, rightNo: 4 },
    ]);
  });
});

describe('comparable', () => {
  it('sorts JSON keys so key order is not a difference', () => {
    expect(comparable('{"b":1,"a":{"d":2,"c":3}}')).toBe(comparable('{"a":{"c":3,"d":2},"b":1}'));
    expect(comparable('plain text')).toBe('plain text');
  });
});
