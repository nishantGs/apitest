import type { AddressInfo } from 'node:net';
import { SyncClient } from '../../../packages/core/src/sync/client.js';
import { buildApp, type App } from '../src/app.js';
import type { Mailer } from '../src/mail.js';
import type { ServerConfig } from '../src/config.js';
import { migrate, openPglite, type Db } from '../src/db.js';

export interface TestServer {
  baseUrl: string;
  app: App;
  db: Db;
  config: ServerConfig;
  client(token?: string): SyncClient;
  close(): Promise<void>;
}

/** The server on a free port, with an in-memory PGlite database. */
export async function startServer(overrides: Partial<ServerConfig> = {}, deps: { mailer?: Mailer } = {}): Promise<TestServer> {
  const db = await openPglite();
  await migrate(db);
  const config: ServerConfig = {
    port: 0,
    host: '127.0.0.1',
    publicUrl: 'http://placeholder',
    signup: 'invite',
    oidc: [],
    oidcReturnUrls: [],
    bodyLimit: 50 * 1024 * 1024,
    sessionDays: 30,
    logLevel: 'warn',
    ...overrides,
  };
  // APITEST_TEST_LOG=1 shows the server log (errors included) while testing.
  const app = await buildApp({ db, config, logger: !!process.env.APITEST_TEST_LOG, mailer: deps.mailer });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  // OIDC redirect URIs and invitation links use the real address.
  config.publicUrl = baseUrl;
  return {
    baseUrl,
    app,
    db,
    config,
    client: (token?: string) => new SyncClient(baseUrl, token),
    close: async () => {
      await app.close();
      await db.close();
    },
  };
}
