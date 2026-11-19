import { maskSecrets } from './variables.js';
import type { RunSummary } from './types.js';

const xmlEscape = (s: string) =>
  s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!)
    // strip characters that are invalid in XML 1.0
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** JUnit XML (understood by GitHub Actions, GitLab, Jenkins, Azure DevOps). One testcase per request. */
export function toJUnit(summary: RunSummary, secrets: string[] = []): string {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const { totals } = summary;
  const suiteName = xmlEscape(summary.collection + (summary.environment ? ` (${summary.environment})` : ''));
  lines.push(
    `<testsuites name="${suiteName}" tests="${totals.requests}" failures="${totals.failedRequests}" time="${(summary.durationMs / 1000).toFixed(3)}">`,
  );
  lines.push(
    `  <testsuite name="${suiteName}" tests="${totals.requests}" failures="${totals.failedRequests}" timestamp="${summary.startedAt}" time="${(summary.durationMs / 1000).toFixed(3)}">`,
  );
  for (const r of summary.results) {
    const time = ((r.response?.timeMs ?? 0) / 1000).toFixed(3);
    const classname = xmlEscape((r.path ?? r.name).replace(/\.ya?ml$/, '').replace(/\//g, '.'));
    const name = r.iteration === undefined ? r.name : `${r.name} [iteration ${r.iteration + 1}]`;
    lines.push(`    <testcase classname="${classname}" name="${xmlEscape(name)}" time="${time}">`);
    if (r.error) {
      lines.push(`      <error message="${xmlEscape(maskSecrets(r.error, secrets))}"/>`);
    } else {
      const failed = r.assertions.filter((a) => !a.passed);
      if (failed.length) {
        const msg = failed.map((a) => a.message).join('\n');
        lines.push(
          `      <failure message="${xmlEscape(maskSecrets(failed[0].message, secrets))}">${xmlEscape(maskSecrets(msg, secrets))}</failure>`,
        );
      }
    }
    const out = [
      `${r.request.method} ${r.request.url}`,
      r.response ? `${r.response.status} ${r.response.statusText}` : '',
      r.attempts ? `Sent ${r.attempts} times (retries)` : '',
    ].filter(Boolean).join('\n');
    lines.push(`      <system-out>${xmlEscape(maskSecrets(out, secrets))}</system-out>`);
    lines.push('    </testcase>');
  }
  lines.push('  </testsuite>', '</testsuites>');
  return lines.join('\n') + '\n';
}

/** JSON report with secrets masked. Response bodies are truncated to keep files small. */
export function toJsonReport(summary: RunSummary, secrets: string[] = [], maxBody = 10_000): string {
  const slim = {
    ...summary,
    results: summary.results.map((r) => ({
      ...r,
      response: r.response && {
        ...r.response,
        json: undefined,
        body: r.response.body.length > maxBody ? r.response.body.slice(0, maxBody) + '...[truncated]' : r.response.body,
      },
    })),
  };
  return maskSecrets(JSON.stringify(slim, null, 2), secrets) + '\n';
}
