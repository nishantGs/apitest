import type { Auth, EnvironmentInput, RequestDef, SavedExample, ScriptSet } from '../types.js';
import type { ApitestBundle } from '../bundle.js';

/** A saved response from the source (Postman saved response, OpenAPI response example). */
export interface ImportedExample {
  name: string;
  request?: SavedExample['request'];
  response: Omit<SavedExample['response'], 'bodyFile' | 'binary'>;
}

/**
 * `request.importedFrom` / `importedFrom` identify the item in the source
 * ("postman:<id>", "openapi:<operationId>") so a re-import updates it.
 */
export type ImportedItem =
  | { kind: 'request'; request: RequestDef; examples?: ImportedExample[] }
  | { kind: 'folder'; name: string; auth?: Auth; scripts?: ScriptSet; description?: string; importedFrom?: string; items: ImportedItem[] };

/** A collection converted from another tool, not yet written to disk. */
export interface ImportedCollection {
  name: string;
  variables: Record<string, string>;
  auth?: Auth;
  scripts?: ScriptSet;
  description?: string;
  items: ImportedItem[];
}

export type ImportFormat = 'apitest' | 'postman' | 'postman-environment' | 'openapi' | 'swagger';

export interface ImportResult {
  format: ImportFormat;
  /** Human readable, e.g. "Postman collection v2.1" or "OpenAPI 3.0.3". */
  formatLabel: string;
  collection?: ImportedCollection;
  /** An apitest bundle: written back as-is (no conversion), see bundle.ts. */
  bundle?: ApitestBundle;
  /** Secret values are still in here; writing goes through the store, which moves them to local state. */
  environments: EnvironmentInput[];
  /** Things that could not be converted exactly. Shown to the user after import. */
  warnings: string[];
}

/** Collects warnings and folds repeats ("... (and 12 more)") so long specs stay readable. */
export class Warnings {
  private seen = new Map<string, number>();
  private order: string[] = [];

  add(message: string): void {
    const n = this.seen.get(message);
    if (n === undefined) this.order.push(message);
    this.seen.set(message, (n ?? 0) + 1);
  }

  list(): string[] {
    return this.order.map((m) => {
      const n = this.seen.get(m)!;
      return n > 1 ? `${m} (${n} times)` : m;
    });
  }
}

export function countItems(items: ImportedItem[]): { requests: number; folders: number; examples: number } {
  let requests = 0;
  let folders = 0;
  let examples = 0;
  for (const it of items) {
    if (it.kind === 'request') {
      requests++;
      examples += it.examples?.length ?? 0;
    } else {
      folders++;
      const sub = countItems(it.items);
      requests += sub.requests;
      folders += sub.folders;
      examples += sub.examples;
    }
  }
  return { requests, folders, examples };
}

/**
 * A script from another tool, kept for review but commented out: it uses an
 * API (Postman's pm.*) that does not exist here, so running it would fail.
 */
export function commentedScript(source: string, lines: string[]): string {
  return [
    `// Imported from ${source}: review. This script is commented out because it uses`,
    `// ${source}'s API. Rewrite it with at.* (see docs/scripting.md), then remove the // marks.`,
    ...lines.map((l) => (l.trim() ? `// ${l}` : '//')),
  ].join('\n');
}

export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export const str = (v: unknown): string => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function truncateName(name: string, max = 100): string {
  const n = name.replace(/\s+/g, ' ').trim();
  return n.length > max ? n.slice(0, max - 1) + '…' : n || 'Untitled';
}
