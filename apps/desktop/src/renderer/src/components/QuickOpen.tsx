import { useEffect, useMemo, useRef, useState } from 'react';
import type { Collection, RequestItem } from '@apitest/core';
import { allRequests, METHOD_CLASS } from '../lib/util';

interface Props {
  collection: Collection;
  onOpen: (item: RequestItem) => void;
  onClose: () => void;
}

/**
 * Scores a fuzzy match: every query character must appear in order. Matches at
 * word starts and runs of consecutive characters score higher. -1 = no match.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    if (ch === ' ') continue;
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    score += found === prev + 1 ? 3 : 1;
    if (found === 0 || /[\s/_.-]/.test(t[found - 1])) score += 2;
    prev = found;
    ti = found + 1;
  }
  return score - t.length * 0.01; // prefer shorter names on ties
}

export function QuickOpen({ collection, onOpen, onClose }: Props) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => input.current?.focus(), []);

  const results = useMemo(() => {
    const items = allRequests(collection.items);
    if (!query.trim()) return items.slice(0, 50);
    return items
      .map((it) => {
        const byName = fuzzyScore(query, it.request.name);
        const byPath = fuzzyScore(query, `${it.request.method} ${it.path}`);
        return { it, score: Math.max(byName >= 0 ? byName + 1 : -1, byPath) };
      })
      .filter((r) => r.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 50)
      .map((r) => r.it);
  }, [collection, query]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (results[index]) onOpen(results[index]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="modal-backdrop quick-open-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="quick-open" role="dialog" aria-label="Go to request">
        <input
          ref={input}
          value={query}
          placeholder="Go to request…"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKey}
          aria-label="Search requests"
        />
        <ul ref={list} role="listbox">
          {results.map((it, i) => (
            <li
              key={it.path}
              role="option"
              aria-selected={i === index}
              className={i === index ? 'active' : ''}
              onMouseMove={() => setIndex(i)}
              onClick={() => onOpen(it)}
            >
              <span className={`method-tag ${METHOD_CLASS[it.request.method]}`}>{it.request.method}</span>
              <span className="qo-name">{it.request.name}</span>
              <span className="qo-path muted">{it.path}</span>
            </li>
          ))}
          {results.length === 0 && <li className="muted qo-empty">No matching requests</li>}
        </ul>
      </div>
    </div>
  );
}
