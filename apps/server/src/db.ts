import pg from 'pg';
import { MIGRATIONS } from './migrations.js';

/** What the server needs from a database: parameterized queries and transactions. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Runs `fn` in a transaction: committed if it returns, rolled back if it throws. */
  tx<R>(fn: (q: Queryable) => Promise<R>): Promise<R>;
  close(): Promise<void>;
  /** "postgres" or "pglite", for /api/health. */
  readonly kind: string;
}

/** A real PostgreSQL server (production, Docker Compose). */
export function openPostgres(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 10 });
  return {
    kind: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async tx<R>(fn: (q: Queryable) => Promise<R>) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await fn({ query: async <T>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[] });
        await client.query('commit');
        return result;
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * PostgreSQL compiled to WebAssembly, in this process (@electric-sql/pglite).
 * For tests, and for trying the server without installing Postgres. One
 * connection only: fine for a small team, not for a busy server.
 * `dataDir` keeps the data on disk; without it everything is in memory.
 */
export async function openPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite(dataDir);
  await db.waitReady;
  return {
    kind: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await db.query(sql, params)).rows as T[];
    },
    async tx<R>(fn: (q: Queryable) => Promise<R>) {
      return db.transaction(async (t) => fn({ query: async <T>(sql: string, params: unknown[] = []) => (await t.query(sql, params)).rows as T[] }));
    },
    close: () => db.close(),
  };
}

/** Applies the migrations this database hasn't had yet, in order, each in its own transaction. */
export async function migrate(db: Db): Promise<number> {
  await db.query('create table if not exists schema_migrations (version integer primary key, applied_at timestamptz not null default now())');
  const done = new Set((await db.query<{ version: number }>('select version from schema_migrations')).map((r) => Number(r.version)));
  let applied = 0;
  for (const [i, sql] of MIGRATIONS.entries()) {
    const version = i + 1;
    if (done.has(version)) continue;
    await db.tx(async (q) => {
      for (const statement of sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await q.query(statement);
      await q.query('insert into schema_migrations (version) values ($1)', [version]);
    });
    applied++;
  }
  return applied;
}
