#!/usr/bin/env node
import { buildApp, SERVER_VERSION } from './app.js';
import { configFromEnv } from './config.js';
import { migrate, openPglite, openPostgres, type Db } from './db.js';

/*
 * apitest sync server.
 *   DATABASE_URL=postgres://...  node dist/index.js   (production: deploy/docker-compose.yml)
 *   APITEST_PGLITE_DIR=./data    node dist/index.js   (no Postgres needed: embedded database)
 */
async function main(): Promise<void> {
  const config = configFromEnv();
  let db: Db;
  if (config.databaseUrl) {
    db = openPostgres(config.databaseUrl);
  } else {
    db = await openPglite(config.pgliteDir);
    if (!config.pgliteDir) console.warn('No DATABASE_URL or APITEST_PGLITE_DIR: using an in-memory database. Everything is lost when the server stops.');
  }
  const applied = await migrate(db);
  const app = await buildApp({ db, config, logger: true });
  app.log.info({ version: SERVER_VERSION, database: db.kind, migrationsApplied: applied, signup: config.signup, oidc: config.oidc.map((p) => p.id) }, 'apitest server starting');

  const stop = async (signal: string) => {
    app.log.info(`${signal}: shutting down`);
    await app.close();
    await db.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
