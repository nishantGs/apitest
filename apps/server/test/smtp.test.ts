import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { configFromEnv } from '../src/config.js';
import { startServer, type TestServer } from './helpers.js';

/*
 * Invitation emails over real SMTP (nodemailer → a local SMTP server), the
 * way APITEST_SMTP_URL configures it: connection, login, sender, recipient
 * and the message itself. A real provider differs only in TLS and address.
 */

interface Received {
  from: string;
  to: string[];
  user?: string;
  pass?: string;
  raw: string;
}

let smtp: SMTPServer;
let smtpPort: number;
const received: Received[] = [];
let s: TestServer;

beforeAll(async () => {
  smtp = new SMTPServer({
    // Plain SMTP on loopback for the test; nodemailer upgrades with STARTTLS when a server offers it.
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    onAuth(auth, session, cb) {
      (session as unknown as { creds: { user?: string; pass?: string } }).creds = { user: auth.username, pass: auth.password };
      if (auth.username === 'apitest@example.com' && auth.password === 'p@ss word') return cb(null, { user: auth.username });
      cb(new Error('Invalid username or password'));
    },
    onData(stream, session, cb) {
      let raw = '';
      stream.setEncoding('utf8');
      stream.on('data', (c: string) => (raw += c));
      stream.on('end', () => {
        const creds = (session as unknown as { creds?: { user?: string; pass?: string } }).creds ?? {};
        received.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          ...creds,
          raw,
        });
        cb();
      });
    },
  });
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
  smtpPort = (smtp.server.address() as AddressInfo).port;
  // The URL as an admin writes it in .env: "@" in the user name and a space in the password encoded.
  const env = configFromEnv({ APITEST_SMTP_URL: `smtp://apitest%40example.com:p%40ss%20word@127.0.0.1:${smtpPort}`, APITEST_MAIL_FROM: 'apitest <apitest@example.com>' });
  s = await startServer({ smtpUrl: env.smtpUrl, mailFrom: env.mailFrom });
}, 60_000);

afterAll(async () => {
  await s?.close();
  await new Promise<void>((resolve) => smtp.close(() => resolve()));
});

describe('invitation emails over SMTP', () => {
  it('logs in and delivers the invitation with its link', async () => {
    const owner = s.client();
    await owner.register({ email: 'olivia@example.com', password: 'correct horse battery', name: 'Olivia' });
    const team = await owner.createWorkspace('Orders team');
    const res = await owner.invite(team.id, 'pat@example.com', 'editor');
    expect(res).toMatchObject({ added: false, emailed: true });
    if (res.added) throw new Error('expected an invitation');

    expect(received).toHaveLength(1);
    const [mail] = received;
    expect(mail.user).toBe('apitest@example.com');
    expect(mail.pass).toBe('p@ss word');
    expect(mail.from).toBe('apitest@example.com');
    expect(mail.to).toEqual(['pat@example.com']);
    expect(mail.raw).toMatch(/^From: apitest <apitest@example\.com>/m);
    expect(mail.raw).toMatch(/^To: pat@example\.com/m);
    expect(mail.raw).toMatch(/^Subject: /m);
    // Quoted-printable may wrap long lines: compare without soft line breaks.
    expect(mail.raw.replace(/=\r?\n/g, '')).toContain(res.url);
  });

  it('a wrong password at the mail server: the invitation is still made, with the reason', async () => {
    const env = configFromEnv({ APITEST_SMTP_URL: `smtp://apitest%40example.com:wrong@127.0.0.1:${smtpPort}` });
    const other = await startServer({ smtpUrl: env.smtpUrl });
    try {
      const owner = other.client();
      await owner.register({ email: 'olivia@example.com', password: 'correct horse battery', name: 'Olivia' });
      const team = await owner.createWorkspace('Team');
      const res = await owner.invite(team.id, 'quinn@example.com', 'viewer');
      expect(res).toMatchObject({ added: false, emailed: false });
      expect(res.emailError).toMatch(/Invalid username or password.*Send the link yourself/);
      if (!res.added) expect(res.url).toContain('/invite/');
    } finally {
      await other.close();
    }
  });

  it('a mail server that is down: the invitation is still made', async () => {
    const other = await startServer({ smtpUrl: 'smtp://127.0.0.1:9', mailFrom: 'apitest <apitest@example.com>' });
    try {
      const owner = other.client();
      await owner.register({ email: 'olivia@example.com', password: 'correct horse battery', name: 'Olivia' });
      const team = await owner.createWorkspace('Team');
      const res = await owner.invite(team.id, 'rae@example.com', 'viewer');
      expect(res).toMatchObject({ added: false, emailed: false });
      expect(res.emailError).toMatch(/Send the link yourself/);
    } finally {
      await other.close();
    }
  });
});
