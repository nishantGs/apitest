import type { RunSummary, SharedRun, SharedRunResult } from '../types.js';

/** At most this many results in a shared run (the rest are left out, counted in totals). */
export const SHARED_RUN_MAX_RESULTS = 2000;
const MAX_TEXT = 500;

const cut = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);

/**
 * A run summary as shared with a workspace (M12): per request its name,
 * method, URL, status, time, verdict, error and failed assertions. No bodies,
 * no headers, no extracted values. Pass a summary that is already masked
 * (the app masks every result it shows; the CLI masks its reports).
 */
export function toSharedRun(summary: RunSummary, opts: { source: 'app' | 'cli'; folder?: string; stopped?: boolean }): SharedRun {
  const results: SharedRunResult[] = summary.results.slice(0, SHARED_RUN_MAX_RESULTS).map((r) => ({
    name: r.name,
    ...(r.path ? { path: r.path } : {}),
    method: r.request.method,
    url: cut(r.request.url),
    ...(r.response ? { status: r.response.status, timeMs: r.response.timeMs } : {}),
    passed: r.passed,
    ...(r.error ? { error: cut(r.error) } : {}),
    failures: r.assertions.filter((a) => !a.passed).map((a) => cut(a.message)),
    ...(r.iteration !== undefined ? { iteration: r.iteration } : {}),
    ...(r.attempts ? { attempts: r.attempts } : {}),
  }));
  return {
    collection: summary.collection,
    ...(summary.environment ? { environment: summary.environment } : {}),
    ...(opts.folder ? { folder: opts.folder } : {}),
    startedAt: summary.startedAt,
    durationMs: summary.durationMs,
    ...(summary.iterations ? { iterations: summary.iterations } : {}),
    ...(summary.dataFile ? { dataFile: summary.dataFile } : {}),
    totals: summary.totals,
    passed: summary.passed,
    ...(opts.stopped ? { stopped: true } : {}),
    source: opts.source,
    results,
  };
}

/** Checks a shared run sent to the server. Returns a reason when it is not one. */
export function invalidSharedRun(v: unknown): string | undefined {
  const r = v as SharedRun;
  if (!r || typeof r !== 'object') return 'run must be an object';
  if (typeof r.collection !== 'string' || typeof r.startedAt !== 'string' || typeof r.durationMs !== 'number') return 'run needs collection, startedAt and durationMs';
  if (typeof r.passed !== 'boolean' || (r.source !== 'app' && r.source !== 'cli')) return 'run needs passed and source (app or cli)';
  const t = r.totals;
  if (!t || [t.requests, t.failedRequests, t.assertions, t.failedAssertions].some((n) => typeof n !== 'number')) return 'run needs totals';
  if (!Array.isArray(r.results) || r.results.length > SHARED_RUN_MAX_RESULTS) return `run needs results (at most ${SHARED_RUN_MAX_RESULTS})`;
  for (const x of r.results) {
    if (!x || typeof x.name !== 'string' || typeof x.method !== 'string' || typeof x.url !== 'string' || typeof x.passed !== 'boolean' || !Array.isArray(x.failures)) {
      return 'every result needs name, method, url, passed and failures';
    }
    // Only these fields: a result never carries bodies or headers.
    const extra = Object.keys(x).filter((k) => !['name', 'path', 'method', 'url', 'status', 'timeMs', 'passed', 'error', 'failures', 'iteration', 'attempts'].includes(k));
    if (extra.length) return `unexpected result fields: ${extra.join(', ')}`;
  }
  return undefined;
}
