#!/usr/bin/env node
import { buildApp, SERVER_VERSION } from './app.js';
import { configFromEnv } from './config.js';
import { smtpMailer } from './mail.js';
import { migrate, openPglite, openPostgres, type Db } from './db.js';

/*
 * apitest sync server.
 *   DATABASE_URL=postgres://...  node dist/index.js   (production: deploy/docker-compose.yml)
 *   APITEST_PGLITE_DIR=./data    node dist/index.js   (no Postgres needed: embedded database)
 */
/**
 * `node dist/index.js --test-mail you@example.com`: sends one email with the
 * APITEST_SMTP_URL / APITEST_MAIL_FROM settings and exits (0 sent, 1 failed).
 * For checking the mail settings without making an invitation.
 */
async function testMail(to: string): Promise<void> {
  const config = configFromEnv();
  if (!config.smtpUrl) throw new Error('APITEST_SMTP_URL is not set');
  const from = config.mailFrom ?? `apitest <no-reply@${new URL(config.publicUrl).hostname}>`;
  await smtpMailer(config.smtpUrl, from).send({
    to,
    subject: 'apitest: test email',
    text: `This is a test email from the apitest server at ${config.publicUrl}.\nInvitation emails will look like they come from: ${from}\n`,
    html: `<p>This is a test email from the apitest server at ${config.publicUrl}.</p><p>Invitation emails will look like they come from: ${from.replace(/</g, '&lt;')}</p>`,
  });
  console.log(`Sent a test email to ${to} from ${from}.`);
}

async function main(): Promise<void> {
  const at = process.argv.indexOf('--test-mail');
  if (at >= 0) {
    const to = process.argv[at + 1];
    if (!to) throw new Error('Usage: --test-mail <email address>');
    return testMail(to);
  }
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
