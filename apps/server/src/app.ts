import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import { invalidSharedRun, isId, itemsToBundle, uuidv7, type SharedRun, type SyncItem } from '@apitest/core';
import { Presence, type PresenceChange } from './presence.js';
import type { ServerConfig } from './config.js';
import { hashPassword, newToken, tokenHash, verifyPassword } from './crypto.js';
import type { Db, Queryable } from './db.js';
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized } from './errors.js';
import { Hub } from './hub.js';
import { Locks } from './locks.js';
import { addedMail, invitationMail, smtpMailer, type Mail, type Mailer } from './mail.js';
import { OidcService, type OidcClaims } from './oidc.js';

export const SERVER_VERSION = '0.1.0';

type Role = 'owner' | 'editor' | 'viewer';
const ROLES: Role[] = ['owner', 'editor', 'viewer'];
const RANK: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 };

interface User {
  id: string;
  email: string;
  name: string;
}

export interface AppDeps {
  db: Db;
  config: ServerConfig;
  /** For tests: how the server talks to OIDC providers. */
  fetchFn?: typeof fetch;
  logger?: boolean;
  /** How invitation emails go out. Default: SMTP when APITEST_SMTP_URL is set, else none (owners copy links). */
  mailer?: Mailer;
}

/** The name of the workspace every account gets for itself. */
export const PERSONAL_WORKSPACE = 'My Workspace';

/** Small in-memory limiter for sign-in attempts (per IP and email). */
class Limiter {
  private hits = new Map<string, number[]>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}
  check(key: string): void {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) throw new HttpError(429, 'too_many_attempts', 'Too many attempts. Wait a few minutes and try again.');
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.hits.clear();
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const toUser = (r: { id: string; email: string; name: string }): User => ({ id: r.id, email: r.email, name: r.name });
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d));

/** JSON with sorted keys: whether an upload changed an item, whatever order its keys come in. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A small self-contained HTML page (invitation links, the end of a browser sign-in). `body` must be escaped already. */
function htmlPage(reply: FastifyReply, title: string, body: string) {
  return reply
    .type('text/html; charset=utf-8')
    .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
    .header('referrer-policy', 'no-referrer')
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:10vh auto;padding:0 16px;color:#1d1d22;background:#f7f7f8}@media(prefers-color-scheme:dark){body{color:#e7e7ea;background:#17171b}}</style></head><body>${body}</body></html>`,
    );
}

/** How long an app sign-in may take, browser included. */
const POLL_MINUTES = 10;

export async function buildApp(deps: AppDeps): Promise<FastifyInstance & { hub: Hub }> {
  const { db, config } = deps;
  const app = Fastify({ logger: deps.logger ? { level: config.logLevel } : false, bodyLimit: config.bodyLimit, trustProxy: true });
  const hub = new Hub();
  const locks = new Locks((l) => hub.publish({ type: 'lock.changed', ...l }));
  app.addHook('onClose', async () => locks.close());
  const presence = new Presence();
  const announcePresence = (changes: PresenceChange[]) => {
    for (const c of changes) hub.publish({ type: 'presence.changed', ...c });
  };
  const oidc = new OidcService(db, config, deps.fetchFn);
  const loginLimiter = new Limiter(10, 10 * 60 * 1000);
  const signupLimiter = new Limiter(20, 60 * 60 * 1000);
  const pollLimiter = new Limiter(30, 10 * 60 * 1000);
  const mailer: Mailer | undefined =
    deps.mailer ?? (config.smtpUrl ? smtpMailer(config.smtpUrl, config.mailFrom ?? `apitest <no-reply@${new URL(config.publicUrl).hostname}>`) : undefined);

  /** Sends one email; never throws (the invitation is made either way). Says why it failed, if it did. */
  async function sendMail(mail: Mail, log: FastifyRequest['log']): Promise<{ emailed: boolean; emailError?: string }> {
    if (!mailer) return { emailed: false };
    try {
      await Promise.race([
        mailer.send(mail),
        new Promise((_, reject) => setTimeout(() => reject(new Error('the mail server did not answer in time')), 20_000).unref()),
      ]);
      return { emailed: true };
    } catch (err) {
      log.warn({ err, to: mail.to }, 'invitation email failed');
      return { emailed: false, emailError: `The email could not be sent (${(err as Error).message}). Send the link yourself.` };
    }
  }

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ code: err.code, message: err.message });
    if (err.validation) return reply.status(400).send({ code: 'bad_request', message: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ code: 'bad_request', message: err.message });
    req.log.error(err);
    return reply.status(500).send({ code: 'internal', message: 'Something went wrong on the server' });
  });

  // ---------- sessions ----------

  async function createSession(userId: string): Promise<string> {
    const token = newToken();
    await db.query(`insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))`, [tokenHash(token), userId, config.sessionDays]);
    return token;
  }

  function bearer(req: FastifyRequest): string | undefined {
    const h = req.headers.authorization;
    const m = h && /^Bearer\s+(.+)$/i.exec(h);
    if (m) return m[1].trim();
    const q = (req.query as Record<string, unknown> | undefined)?.token;
    return typeof q === 'string' ? q : undefined;
  }

  async function userFor(token: string | undefined): Promise<User | undefined> {
    if (!token) return undefined;
    const rows = await db.query<User & { last_used_at: Date }>(
      `select u.id, u.email, u.name, s.last_used_at from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now()`,
      [tokenHash(token)],
    );
    const r = rows[0];
    if (!r) return undefined;
    if (Date.now() - new Date(r.last_used_at).getTime() > 60 * 60 * 1000) {
      await db.query('update sessions set last_used_at = now() where token_hash = $1', [tokenHash(token)]);
    }
    return toUser(r);
  }

  async function requireUser(req: FastifyRequest): Promise<User> {
    const user = await userFor(bearer(req));
    if (!user) throw unauthorized();
    return user;
  }

  // ---------- workspaces and roles ----------

  async function membership(q: Queryable, workspaceId: string, userId: string): Promise<{ role: Role; name: string } | undefined> {
    if (!isId(workspaceId)) throw notFound('No such workspace');
    const rows = await q.query<{ role: Role; name: string }>(
      'select m.role, w.name from memberships m join workspaces w on w.id = m.workspace_id where m.workspace_id = $1 and m.user_id = $2',
      [workspaceId, userId],
    );
    return rows[0];
  }

  /** The user's role in the workspace; 404 for non-members (so workspace ids don't leak), 403 if the role is too low. */
  async function requireRole(workspaceId: string, user: User, min: Role, q: Queryable = db): Promise<{ role: Role; name: string }> {
    const m = await membership(q, workspaceId, user.id);
    if (!m) throw notFound('No such workspace');
    if (RANK[m.role] < RANK[min]) {
      throw forbidden(min === 'owner' ? 'Only owners of this workspace can do that' : 'Viewers can look but not change anything in this workspace');
    }
    return m;
  }

  const summary = (r: { id: string; name: string; role: Role; created_at: Date; personal?: boolean }) => ({
    id: r.id,
    name: r.name,
    role: r.role,
    createdAt: iso(r.created_at),
    ...(r.personal ? { personal: true } : {}),
  });

  /** Every account has a personal workspace; it is made the first time it is needed. */
  async function ensurePersonal(userId: string): Promise<void> {
    const [has] = await db.query('select 1 from workspaces where personal_of = $1', [userId]);
    if (has) return;
    const id = uuidv7();
    try {
      await db.tx(async (q) => {
        await q.query('insert into workspaces (id, name, created_by, personal_of) values ($1, $2, $3, $3)', [id, PERSONAL_WORKSPACE, userId]);
        await q.query(`insert into memberships (workspace_id, user_id, role) values ($1, $2, 'owner')`, [id, userId]);
      });
    } catch (err) {
      // Two requests at once: the other one made it.
      if (!/workspaces_personal|unique|duplicate/i.test((err as Error).message)) throw err;
    }
  }

  async function markVerified(q: Queryable, userId: string): Promise<void> {
    await q.query('update users set email_verified = true where id = $1 and not email_verified', [userId]);
  }

  async function emailVerified(q: Queryable, userId: string): Promise<boolean> {
    const [u] = await q.query<{ email_verified: boolean }>('select email_verified from users where id = $1', [userId]);
    return !!u?.email_verified;
  }

  /**
   * An account whose email is proven joins the workspaces it was invited to by
   * email, without a link (like Postman). Unproven accounts (a password
   * account nobody checked) still need the link, so nobody can claim someone
   * else's invitation by signing up with their address.
   */
  async function acceptPending(user: User): Promise<void> {
    if (!(await emailVerified(db, user.id))) return;
    const pending = await db.query<{ id: string }>('select id from invitations where lower(email) = lower($1) and accepted_at is null and expires_at > now()', [
      user.email,
    ]);
    for (const { id } of pending) {
      const wid = await db.tx(async (q) => {
        const [inv] = await q.query<InvitationRow>(
          `select i.id, i.workspace_id, i.email, i.role, i.expires_at, i.accepted_at, w.name as workspace_name, null as invited_by_name
             from invitations i join workspaces w on w.id = i.workspace_id where i.id = $1 and i.accepted_at is null`,
          [id],
        );
        if (!inv) return undefined;
        await acceptInvitation(q, inv, user);
        return inv.workspace_id;
      });
      if (wid) hub.publish({ type: 'members.changed', workspaceId: wid });
    }
  }

  /** The user's workspaces, the personal one first (made if missing; email invitations accepted first). */
  async function workspacesOf(user: User) {
    await ensurePersonal(user.id);
    await acceptPending(user);
    const rows = await db.query<{ id: string; name: string; role: Role; created_at: Date; personal: boolean }>(
      `select w.id, w.name, m.role, w.created_at, (w.personal_of is not null) as personal
         from memberships m join workspaces w on w.id = m.workspace_id where m.user_id = $1
        order by (w.personal_of is null), w.name, w.created_at`,
      [user.id],
    );
    return rows.map(summary);
  }

  async function isPersonal(q: Queryable, workspaceId: string): Promise<boolean> {
    const [r] = await q.query<{ personal: boolean }>('select (personal_of is not null) as personal from workspaces where id = $1', [workspaceId]);
    return !!r?.personal;
  }
  const personalOnly = () => conflict(`${PERSONAL_WORKSPACE} is only for you. To share, put the collection in a team workspace (Share).`, 'personal_workspace');

  async function ownerCount(q: Queryable, workspaceId: string): Promise<number> {
    const [r] = await q.query<{ n: number }>(`select count(*)::int as n from memberships where workspace_id = $1 and role = 'owner'`, [workspaceId]);
    return Number(r.n);
  }

  // ---------- invitations ----------

  interface InvitationRow {
    id: string;
    workspace_id: string;
    email: string;
    role: Role;
    expires_at: Date;
    accepted_at: Date | null;
    workspace_name: string;
    invited_by_name: string | null;
  }

  async function findInvitation(q: Queryable, token: string): Promise<InvitationRow | undefined> {
    const rows = await q.query<InvitationRow>(
      `select i.id, i.workspace_id, i.email, i.role, i.expires_at, i.accepted_at, w.name as workspace_name, u.name as invited_by_name
         from invitations i join workspaces w on w.id = i.workspace_id left join users u on u.id = i.invited_by
        where i.token_hash = $1`,
      [tokenHash(token)],
    );
    return rows[0];
  }

  function usableInvitation(inv: InvitationRow | undefined): InvitationRow {
    if (!inv) throw notFound('This invitation does not exist or was withdrawn');
    if (inv.accepted_at) throw conflict('This invitation was already used', 'invitation_used');
    if (new Date(inv.expires_at).getTime() < Date.now()) throw new HttpError(410, 'invitation_expired', 'This invitation has expired. Ask for a new one.');
    return inv;
  }

  async function acceptInvitation(q: Queryable, inv: InvitationRow, user: User) {
    if (inv.email.toLowerCase() !== user.email.toLowerCase()) {
      throw forbidden(`This invitation is for ${inv.email}. Sign in with that address to accept it.`);
    }
    // Already a member: keep the higher of the two roles.
    await q.query(
      `insert into memberships (workspace_id, user_id, role) values ($1, $2, $3)
       on conflict (workspace_id, user_id) do update set role = case
         when (case excluded.role when 'owner' then 2 when 'editor' then 1 else 0 end) > (case memberships.role when 'owner' then 2 when 'editor' then 1 else 0 end)
         then excluded.role else memberships.role end`,
      [inv.workspace_id, user.id, inv.role],
    );
    await q.query('update invitations set accepted_at = now(), accepted_by = $2 where id = $1', [inv.id, user.id]);
    // The invitation reached this address: the email is proven.
    await markVerified(q, user.id);
  }

  async function signupAllowed(email: string, inviteToken?: string): Promise<InvitationRow | undefined> {
    const invitation = inviteToken ? usableInvitation(await findInvitation(db, inviteToken)) : undefined;
    if (invitation) {
      if (invitation.email.toLowerCase() !== email.toLowerCase()) throw forbidden(`This invitation is for ${invitation.email}`);
      return invitation;
    }
    if (config.signup === 'open') return undefined;
    const [{ n }] = await db.query<{ n: number }>('select count(*)::int as n from users');
    // The very first account can always be made: someone has to set the server up.
    if (Number(n) === 0) return undefined;
    // An invitation by email (accepted after signing up) also counts.
    const [pending] = await db.query<{ n: number }>(
      `select count(*)::int as n from invitations where lower(email) = lower($1) and accepted_at is null and expires_at > now()`,
      [email],
    );
    if (Number(pending.n) > 0) return undefined;
    throw forbidden('This server only creates accounts for people who were invited. Ask a workspace owner for an invitation.');
  }

  // ---------- routes: health and sign-in ----------

  app.get('/api/health', async () => {
    await db.query('select 1');
    return { ok: true, version: SERVER_VERSION, database: db.kind };
  });

  // email: invitations are sent by email (else owners copy the link).
  app.get('/api/auth/providers', async () => ({ password: true, signup: config.signup, oidc: oidc.providers(), email: !!mailer }));

  app.post('/api/auth/register', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = str(b.email).toLowerCase();
    const password = typeof b.password === 'string' ? b.password : '';
    const name = str(b.name) || email.split('@')[0];
    signupLimiter.check(req.ip);
    if (!EMAIL_RE.test(email) || email.length > 254) throw badRequest('Enter a valid email address');
    if (password.length < 8) throw badRequest('Use a password of at least 8 characters');
    if (password.length > 512) throw badRequest('That password is too long');
    const inviteToken = str(b.inviteToken) || undefined;
    const invitation = await signupAllowed(email, inviteToken);
    const id = uuidv7();
    const hash = await hashPassword(password);
    try {
      await db.tx(async (q) => {
        await q.query('insert into users (id, email, name, password_hash) values ($1, $2, $3, $4)', [id, email, name.slice(0, 200), hash]);
        if (invitation) await acceptInvitation(q, invitation, { id, email, name });
      });
    } catch (err) {
      if (/users_email|unique/i.test((err as Error).message)) throw conflict('An account with this email exists already. Sign in instead.', 'email_taken');
      throw err;
    }
    return { user: { id, email, name }, token: await createSession(id) };
  });

  app.post('/api/auth/login', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = str(b.email).toLowerCase();
    const password = typeof b.password === 'string' ? b.password : '';
    loginLimiter.check(`${req.ip}|${email}`);
    const [row] = await db.query<User & { password_hash: string | null }>('select id, email, name, password_hash from users where lower(email) = $1', [email]);
    if (!(await verifyPassword(password, row?.password_hash))) throw new HttpError(401, 'bad_credentials', 'Wrong email or password');
    return { user: toUser(row), token: await createSession(row.id) };
  });

  app.post('/api/auth/logout', async (req) => {
    const token = bearer(req);
    if (token) await db.query('delete from sessions where token_hash = $1', [tokenHash(token)]);
    return { ok: true };
  });

  app.get('/api/me', async (req) => {
    const user = await requireUser(req);
    return { user, workspaces: await workspacesOf(user) };
  });

  // ----- OIDC -----

  app.get('/api/auth/oidc/:provider/start', async (req, reply) => {
    const { provider } = req.params as { provider: string };
    const returnTo = str((req.query as Record<string, unknown>).returnTo);
    if (!returnTo) throw badRequest('returnTo is required');
    return reply.redirect(await oidc.start(provider, returnTo));
  });

  async function userForOidc(c: OidcClaims): Promise<User> {
    const [linked] = await db.query<User>(
      'select u.id, u.email, u.name from user_identities i join users u on u.id = i.user_id where i.provider = $1 and i.subject = $2',
      [c.provider, c.subject],
    );
    if (linked) {
      if (c.emailVerified && c.email && c.email.toLowerCase() === linked.email.toLowerCase()) await markVerified(db, linked.id);
      return toUser(linked);
    }
    if (!c.email || !EMAIL_RE.test(c.email)) throw forbidden('The sign-in provider did not share an email address');
    const email = c.email.toLowerCase();
    const [existing] = await db.query<User>('select id, email, name from users where lower(email) = $1', [email]);
    if (existing) {
      // Joining an existing account needs the provider to vouch for the address.
      if (!c.emailVerified) throw conflict(`An account for ${email} exists already. Sign in with your password.`, 'email_taken');
      await db.query('insert into user_identities (provider, subject, user_id, email) values ($1, $2, $3, $4) on conflict do nothing', [c.provider, c.subject, existing.id, email]);
      await markVerified(db, existing.id);
      return toUser(existing);
    }
    await signupAllowed(email);
    const user: User = { id: uuidv7(), email, name: (c.name ?? email.split('@')[0]).slice(0, 200) };
    await db.tx(async (q) => {
      await q.query('insert into users (id, email, name, email_verified) values ($1, $2, $3, $4)', [user.id, user.email, user.name, !!c.emailVerified]);
      await q.query('insert into user_identities (provider, subject, user_id, email) values ($1, $2, $3, $4)', [c.provider, c.subject, user.id, email]);
    });
    return user;
  }

  app.get('/api/auth/oidc/:provider/callback', async (req, reply) => {
    const { provider } = req.params as { provider: string };
    const res = await oidc.callback(provider, req.query as Record<string, string>);
    if (res.pollHash) {
      // An app sign-in: the result goes into the database for the app to collect; the browser gets a page.
      let error = res.error ?? (res.claims ? undefined : 'Sign-in failed');
      if (!error) {
        try {
          const user = await userForOidc(res.claims!);
          await db.query('update oidc_polls set user_id = $2 where poll_hash = $1', [res.pollHash, user.id]);
        } catch (err) {
          error = err instanceof HttpError ? err.message : 'Sign-in failed';
        }
      }
      if (error) await db.query('update oidc_polls set error = $2 where poll_hash = $1', [res.pollHash, error]);
      return reply.redirect(`${config.publicUrl}/signed-in${error ? `?error=${encodeURIComponent(error)}` : ''}`);
    }
    const back = new URL(res.returnTo);
    if (res.error || !res.claims) {
      back.searchParams.set('error', res.error ?? 'Sign-in failed');
      return reply.redirect(back.toString());
    }
    try {
      const user = await userForOidc(res.claims);
      back.searchParams.set('code', await oidc.issueLoginCode(user.id));
    } catch (err) {
      back.searchParams.set('error', err instanceof HttpError ? err.message : 'Sign-in failed');
    }
    return reply.redirect(back.toString());
  });

  /** App sign-in, step 1: the provider URL to open in the browser, and the token the app polls with. */
  app.post('/api/auth/oidc/:provider/app-start', async (req) => {
    const { provider } = req.params as { provider: string };
    pollLimiter.check(req.ip);
    const pollToken = newToken();
    const pollHash = tokenHash(pollToken);
    // Starting first checks the provider exists (404) before a poll row is made.
    const url = await oidc.start(provider, `${config.publicUrl}/signed-in`, pollHash);
    const [row] = await db.query<{ expires_at: Date }>(
      `insert into oidc_polls (poll_hash, expires_at) values ($1, now() + interval '${POLL_MINUTES} minutes') returning expires_at`,
      [pollHash],
    );
    await db.query('delete from oidc_polls where expires_at < now()');
    return { url, pollToken, expiresAt: iso(row.expires_at) };
  });

  /** App sign-in, step 2: pending until the browser comes back; then the session, once. */
  app.post('/api/auth/oidc/poll', async (req) => {
    const pollToken = str(((req.body ?? {}) as Record<string, unknown>).pollToken);
    if (!pollToken) throw badRequest('pollToken is required');
    const hash = tokenHash(pollToken);
    const [row] = await db.query<{ user_id: string | null; error: string | null }>('select user_id, error from oidc_polls where poll_hash = $1 and expires_at > now()', [hash]);
    if (!row) throw new HttpError(410, 'sign_in_expired', 'This sign-in expired or was already finished. Start again.');
    if (row.error) {
      await db.query('delete from oidc_polls where poll_hash = $1', [hash]);
      throw new HttpError(403, 'sign_in_failed', row.error);
    }
    if (!row.user_id) return { status: 'pending' };
    // Delete-and-return so two polls racing can't both get a session.
    const [done] = await db.query<{ user_id: string }>('delete from oidc_polls where poll_hash = $1 and user_id is not null returning user_id', [hash]);
    if (!done) throw new HttpError(410, 'sign_in_expired', 'This sign-in was already finished. Start again.');
    const [user] = await db.query<User>('select id, email, name from users where id = $1', [done.user_id]);
    return { status: 'done', user: toUser(user), token: await createSession(done.user_id) };
  });

  /** Where the browser lands after an app sign-in. */
  app.get('/signed-in', async (req, reply) => {
    const error = str((req.query as Record<string, unknown>).error);
    return htmlPage(
      reply,
      error ? 'Sign-in failed' : 'Signed in',
      error
        ? `<h1>Sign-in failed</h1><p>${esc(error)}</p><p>Go back to apitest and try again.</p>`
        : '<h1>You are signed in</h1><p>Go back to the apitest app. You can close this tab.</p>',
    );
  });

  app.post('/api/auth/oidc/exchange', async (req) => {
    const code = str(((req.body ?? {}) as Record<string, unknown>).code);
    if (!code) throw badRequest('code is required');
    const userId = await oidc.redeemLoginCode(code);
    const [row] = await db.query<User>('select id, email, name from users where id = $1', [userId]);
    return { user: toUser(row), token: await createSession(userId) };
  });

  // ---------- routes: workspaces ----------

  app.post('/api/workspaces', async (req) => {
    const user = await requireUser(req);
    const name = str(((req.body ?? {}) as Record<string, unknown>).name);
    if (!name || name.length > 200) throw badRequest('Give the workspace a name (up to 200 characters)');
    const id = uuidv7();
    await db.tx(async (q) => {
      await q.query('insert into workspaces (id, name, created_by) values ($1, $2, $3)', [id, name, user.id]);
      await q.query(`insert into memberships (workspace_id, user_id, role) values ($1, $2, 'owner')`, [id, user.id]);
    });
    const [row] = await db.query<{ created_at: Date }>('select created_at from workspaces where id = $1', [id]);
    return { id, name, role: 'owner', createdAt: iso(row.created_at) };
  });

  app.get('/api/workspaces', async (req) => workspacesOf(await requireUser(req)));

  async function members(workspaceId: string) {
    const rows = await db.query<{ user_id: string; email: string; name: string; role: Role }>(
      `select m.user_id, u.email, u.name, m.role from memberships m join users u on u.id = m.user_id where m.workspace_id = $1
        order by case m.role when 'owner' then 0 when 'editor' then 1 else 2 end, u.name`,
      [workspaceId],
    );
    return rows.map((r) => ({ userId: r.user_id, email: r.email, name: r.name, role: r.role }));
  }

  interface CollectionRow {
    id: string;
    name: string;
    version: number;
    updated_at: Date;
    updated_by_name: string | null;
    items: number;
  }
  const collectionSummary = (r: CollectionRow) => ({
    id: r.id,
    name: r.name,
    version: Number(r.version),
    items: Number(r.items),
    updatedAt: iso(r.updated_at),
    ...(r.updated_by_name ? { updatedBy: r.updated_by_name } : {}),
  });
  async function collections(q: Queryable, workspaceId: string, collectionId?: string) {
    const rows = await q.query<CollectionRow>(
      `select c.id, c.name, c.version, c.updated_at, u.name as updated_by_name,
              (select count(*)::int from items i where i.workspace_id = c.workspace_id and i.collection_id = c.id and i.deleted_at is null) as items
         from collections c left join users u on u.id = c.updated_by
        where c.workspace_id = $1 ${collectionId ? 'and c.id = $2' : ''}
        order by c.name`,
      collectionId ? [workspaceId, collectionId] : [workspaceId],
    );
    return rows.map(collectionSummary);
  }

  app.get('/api/workspaces/:wid', async (req) => {
    const user = await requireUser(req);
    const { wid } = req.params as { wid: string };
    const m = await requireRole(wid, user, 'viewer');
    const [w] = await db.query<{ id: string; name: string; created_at: Date; personal: boolean }>(
      'select id, name, created_at, (personal_of is not null) as personal from workspaces where id = $1',
      [wid],
    );
    return { workspace: summary({ ...w, role: m.role }), members: await members(wid), collections: await collections(db, wid) };
  });

  app.patch('/api/workspaces/:wid', async (req) => {
    const user = await requireUser(req);
    const { wid } = req.params as { wid: string };
    const m = await requireRole(wid, user, 'owner');
    const name = str(((req.body ?? {}) as Record<string, unknown>).name);
    if (!name || name.length > 200) throw badRequest('Give the workspace a name (up to 200 characters)');
    await db.query('update workspaces set name = $2 where id = $1', [wid, name]);
    hub.publish({ type: 'workspace.changed', workspaceId: wid, name });
    return { ...m, id: wid, name };
  });

  app.delete('/api/workspaces/:wid', async (req) => {
    const user = await requireUser(req);
    const { wid } = req.params as { wid: string };
    await requireRole(wid, user, 'owner');
    if (await isPersonal(db, wid)) throw conflict(`${PERSONAL_WORKSPACE} can't be deleted (every account has one). Delete its collections instead.`, 'personal_workspace');
    await db.query('delete from workspaces where id = $1', [wid]);
    hub.drop(wid, 'The workspace was deleted');
    return { ok: true };
  });

  app.get('/api/workspaces/:wid/members', async (req) => {
    const user = await requireUser(req);
    const { wid } = req.params as { wid: string };
    await requireRole(wid, user, 'viewer');
    return members(wid);
  });

  app.patch('/api/workspaces/:wid/members/:uid', async (req) => {
    const user = await requireUser(req);
    const { wid, uid } = req.params as { wid: string; uid: string };
    const role = str(((req.body ?? {}) as Record<string, unknown>).role) as Role;
    if (!ROLES.includes(role)) throw badRequest('role must be owner, editor or viewer');
    await db.tx(async (q) => {
      await requireRole(wid, user, 'owner', q);
      if (await isPersonal(q, wid)) throw personalOnly();
      const target = isId(uid) ? await membership(q, wid, uid) : undefined;
      if (!target) throw notFound('That person is not a member of this workspace');
      if (target.role === 'owner' && role !== 'owner' && (await ownerCount(q, wid)) === 1) {
        throw conflict('A workspace needs at least one owner. Make someone else an owner first.', 'last_owner');
      }
      await q.query('update memberships set role = $3 where workspace_id = $1 and user_id = $2', [wid, uid, role]);
    });
    if (role === 'viewer') locks.releaseUser(wid, uid);
    hub.publish({ type: 'members.changed', workspaceId: wid });
    return members(wid);
  });

  app.delete('/api/workspaces/:wid/members/:uid', async (req) => {
    const user = await requireUser(req);
    const { wid, uid } = req.params as { wid: string; uid: string };
    await db.tx(async (q) => {
      // Anyone may leave; only owners may remove someone else.
      await requireRole(wid, user, uid === user.id ? 'viewer' : 'owner', q);
      const target = isId(uid) ? await membership(q, wid, uid) : undefined;
      if (!target) throw notFound('That person is not a member of this workspace');
      if (target.role === 'owner' && (await ownerCount(q, wid)) === 1) {
        throw conflict('A workspace needs at least one owner. Make someone else an owner first, or delete the workspace.', 'last_owner');
      }
      await q.query('delete from memberships where workspace_id = $1 and user_id = $2', [wid, uid]);
    });
    locks.releaseUser(wid, uid);
    announcePresence(presence.clearUser(wid, uid));
    hub.drop(wid, uid === user.id ? 'You left the workspace' : 'You were removed from the workspace', uid);
    hub.publish({ type: 'members.changed', workspaceId: wid });
    return { ok: true };
  });

  // ----- invitations -----

  app.post('/api/workspaces/:wid/invitations', async (req) => {
    const user = await requireUser(req);
    const { wid } = req.params as { wid: string };
    const ws = await requireRole(wid, user, 'owner');
    if (await isPersonal(db, wid)) throw personalOnly();
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = str(b.email).toLowerCase();
    const role = (str(b.role) || 'editor') as Role;
    if (!EMAIL_RE.test(email)) throw badRequest('Enter a valid email address');
    if (!ROLES.includes(role)) throw badRequest('role must be owner, editor or viewer');
    const [already] = await db.query('select 1 from memberships m join users u on u.id = m.user_id where m.workspace_id = $1 and lower(u.email) = $2', [wid, email]);
    if (already) throw conflict(`${email} is already a member of this workspace`, 'already_member');
    // Someone whose email is proven is added straight away, like sharing in Postman.
    const [known] = await db.query<User & { email_verified: boolean }>('select id, email, name, email_verified from users where lower(email) = $1', [email]);
    if (known?.email_verified) {
      await db.query('insert into memberships (workspace_id, user_id, role) values ($1, $2, $3) on conflict do nothing', [wid, known.id, role]);
      await db.query('delete from invitations where workspace_id = $1 and lower(email) = $2 and accepted_at is null', [wid, email]);
      hub.publish({ type: 'members.changed', workspaceId: wid });
      const mail = await sendMail(addedMail({ to: known.email, inviter: user.name || user.email, workspace: ws.name, role }), req.log);
      return { added: true, member: { userId: known.id, email: known.email, name: known.name, role }, ...mail };
    }
    const token = newToken(24);
    const id = uuidv7();
    // A new invitation replaces an unused one for the same address.
    await db.query('delete from invitations where workspace_id = $1 and lower(email) = $2 and accepted_at is null', [wid, email]);
    const [row] = await db.query<{ expires_at: Date }>(
      `insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, $4, $5, $6, now() + interval '7 days') returning expires_at`,
      [id, wid, email, role, tokenHash(token), user.id],
    );
    const url = `${config.publicUrl}/invite/${token}`;
    const mail = await sendMail(invitationMail({ to: email, inviter: user.name || user.email, workspace: ws.name, role, url, expires: new Date(row.expires_at) }), req.log);
    return {
      added: false,
      invitation: { id, email, role, expiresAt: iso(row.expires_at), acceptedAt: null },
      token,
      url,
      ...mail,
    };
  });

  app.get('/api/workspaces/:wid/invitations', async (req) => {
    const user = await requireUser(req);
    const { wid } = req.params as { wid: string };
    await requireRole(wid, user, 'owner');
    const rows = await db.query<{ id: string; email: string; role: Role; expires_at: Date; accepted_at: Date | null }>(
      'select id, email, role, expires_at, accepted_at from invitations where workspace_id = $1 order by created_at desc',
      [wid],
    );
    return rows.map((r) => ({ id: r.id, email: r.email, role: r.role, expiresAt: iso(r.expires_at), acceptedAt: r.accepted_at ? iso(r.accepted_at) : null }));
  });

  app.delete('/api/workspaces/:wid/invitations/:iid', async (req) => {
    const user = await requireUser(req);
    const { wid, iid } = req.params as { wid: string; iid: string };
    await requireRole(wid, user, 'owner');
    if (!isId(iid)) throw notFound('No such invitation');
    await db.query('delete from invitations where workspace_id = $1 and id = $2 and accepted_at is null', [wid, iid]);
    return { ok: true };
  });

  /** What an invitation is for, before signing in (the token itself is the secret). */
  app.get('/api/invitations/:token', async (req) => {
    const inv = usableInvitation(await findInvitation(db, (req.params as { token: string }).token));
    return { workspace: { id: inv.workspace_id, name: inv.workspace_name }, email: inv.email, role: inv.role, invitedBy: inv.invited_by_name, expiresAt: iso(inv.expires_at) };
  });

  app.post('/api/invitations/:token/accept', async (req) => {
    const user = await requireUser(req);
    const token = (req.params as { token: string }).token;
    const wid = await db.tx(async (q) => {
      const inv = usableInvitation(await findInvitation(q, token));
      await acceptInvitation(q, inv, user);
      return inv.workspace_id;
    });
    hub.publish({ type: 'members.changed', workspaceId: wid });
    return (await workspacesOf(user)).find((w) => w.id === wid);
  });

  /** The page an invitation link opens: what it is for, and how to accept it in the app. */
  app.get('/invite/:token', async (req, reply) => {
    const token = (req.params as { token: string }).token;
    let body: string;
    try {
      const inv = usableInvitation(await findInvitation(db, token));
      body = `<h1>Join “${esc(inv.workspace_name)}”</h1>
<p>${inv.invited_by_name ? `${esc(inv.invited_by_name)} invited` : 'You were invited as'} <b>${esc(inv.email)}</b> to work on API collections together in apitest, as ${inv.role === 'owner' ? 'an owner' : `an ${inv.role === 'editor' ? 'editor' : 'viewer'}`}.</p>
<p>In the apitest desktop app, open <b>Workspaces → Join with an invitation</b> and paste this page's address. The invitation expires on ${esc(new Date(inv.expires_at).toUTCString())}.</p>`;
    } catch (err) {
      body = `<h1>Invitation</h1><p>${esc((err as Error).message)}</p>`;
    }
    return htmlPage(reply, 'apitest invitation', body);
  });

  // ---------- routes: collections ----------

  interface ItemRow {
    id: string;
    kind: SyncItem['kind'];
    parent_id: string | null;
    sort: number;
    name: string;
    file_name: string;
    data: unknown;
    version: number;
    updated_at: Date;
    updated_by_name: string | null;
    deleted_at: Date | null;
  }
  const toItem = (r: ItemRow) => ({
    id: r.id,
    kind: r.kind,
    parentId: r.parent_id,
    sort: Number(r.sort),
    name: r.name,
    fileName: r.file_name,
    data: r.data,
    version: Number(r.version),
    updatedAt: iso(r.updated_at),
    ...(r.updated_by_name ? { updatedBy: r.updated_by_name } : {}),
    ...(r.deleted_at ? { deleted: true } : {}),
  });
  /** An item as clients send it: only the fields that describe it, none of the server's bookkeeping. */
  const bare = (it: { id: string; kind: SyncItem['kind']; parentId: string | null; sort: number; name: string; fileName: string; data: unknown }): SyncItem =>
    ({ id: it.id, kind: it.kind, parentId: it.parentId, sort: it.sort, name: it.name, fileName: it.fileName, data: it.data }) as SyncItem;
  const ITEM_COLUMNS = `i.id, i.kind, i.parent_id, i.sort, i.name, i.file_name, i.data, i.version, i.updated_at, u.name as updated_by_name, i.deleted_at`;
  const comparable = (it: { kind: string; parentId: string | null; sort: number; name: string; fileName: string; data: unknown }) =>
    stable({ kind: it.kind, parentId: it.parentId, sort: Number(it.sort), name: it.name, fileName: it.fileName, data: it.data });

  app.get('/api/workspaces/:wid/collections', async (req) => {
    const user = await requireUser(req);
    const { wid } = req.params as { wid: string };
    await requireRole(wid, user, 'viewer');
    return collections(db, wid);
  });

  /** Throws a 400 unless `list` is a complete, storable collection whose root is `cid`. */
  function checkStorable(list: unknown, cid: string): SyncItem[] {
    try {
      // The same checks a download makes before writing files: a stored collection always writes back.
      itemsToBundle(list);
    } catch (err) {
      throw badRequest(`The collection can't be stored: ${(err as Error).message}`, 'invalid_items');
    }
    const items = list as SyncItem[];
    // Postgres can't store NUL in text; clients send such content as base64.
    if (JSON.stringify(items).includes('\\u0000')) throw badRequest('Text with a NUL character must be sent as base64', 'invalid_items');
    const root = items.find((i) => i.kind === 'collection')!;
    if (root.id !== cid) throw badRequest(`The collection item's id (${root.id}) is not the id in the URL (${cid})`, 'invalid_items');
    return items;
  }

  interface StoreResult {
    /** Items written or deleted by this change (empty: nothing changed, the version stays). */
    changed: { id: string; kind: SyncItem['kind']; deleted?: true }[];
    summary: ReturnType<typeof collectionSummary>;
  }

  /**
   * Makes the stored collection equal to `list` (already checked), inside a
   * transaction that holds the collection row: unchanged items keep their
   * version, changed and new ones get the next version, items not in the
   * list become tombstones. Used by whole uploads and item changes alike.
   */
  async function storeCollection(q: Queryable, wid: string, cid: string, user: User, list: SyncItem[], existing: Map<string, ItemRow>, version: number): Promise<StoreResult> {
    const root = list.find((i) => i.kind === 'collection')!;
    const next = version + 1;
    const changed: StoreResult['changed'] = [];
    const toWrite = list.filter((it) => {
      const ex = existing.get(it.id);
      return !(ex && !ex.deleted_at && comparable(toItem(ex)) === comparable(it));
    });
    const incoming = new Set(list.map((i) => i.id));
    const toDelete = [...existing.values()].filter((ex) => !incoming.has(ex.id) && !ex.deleted_at);
    const held = locks.heldByOthers(wid, cid, [...toWrite.map((i) => i.id), ...toDelete.map((i) => i.id)], user.id);
    if (held) {
      // The name the holder sees (the stored one), not the name in the refused change.
      const what = existing.get(held.itemId)?.name ?? list.find((i) => i.id === held.itemId)?.name ?? 'this item';
      throw new HttpError(423, 'locked', `${held.holder.name} is editing “${what}” right now. Try again when they are done.`);
    }
    for (const it of toWrite) {
      await q.query(
        `insert into items (workspace_id, collection_id, id, kind, parent_id, sort, name, file_name, data, version, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9::json, $10, $11)
         on conflict (workspace_id, collection_id, id) do update set
           kind = excluded.kind, parent_id = excluded.parent_id, sort = excluded.sort, name = excluded.name, file_name = excluded.file_name,
           data = excluded.data, version = excluded.version, updated_by = excluded.updated_by, updated_at = now(), deleted_at = null`,
        [wid, cid, it.id, it.kind, it.parentId, it.sort, String(it.name ?? ''), it.fileName, JSON.stringify(it.data), next, user.id],
      );
      changed.push({ id: it.id, kind: it.kind });
    }
    for (const ex of toDelete) {
      await q.query('update items set deleted_at = now(), version = $4, updated_by = $5, updated_at = now() where workspace_id = $1 and collection_id = $2 and id = $3', [
        wid,
        cid,
        ex.id,
        next,
        user.id,
      ]);
      changed.push({ id: ex.id, kind: ex.kind, deleted: true });
    }
    if (changed.length) {
      await q.query('update collections set version = $3, name = $4, updated_at = now(), updated_by = $5 where workspace_id = $1 and id = $2', [wid, cid, next, root.name, user.id]);
    }
    return { changed, summary: (await collections(q, wid, cid))[0] };
  }

  /** The collection row (locked for this transaction) and all its items, tombstones included. */
  async function lockCollection(q: Queryable, wid: string, cid: string): Promise<{ version: number; existing: Map<string, ItemRow> } | undefined> {
    const [col] = await q.query<{ version: number }>('select version from collections where workspace_id = $1 and id = $2 for update', [wid, cid]);
    if (!col) return undefined;
    const rows = await q.query<ItemRow>(`select ${ITEM_COLUMNS} from items i left join users u on u.id = i.updated_by where i.workspace_id = $1 and i.collection_id = $2`, [wid, cid]);
    return { version: Number(col.version), existing: new Map(rows.map((r) => [r.id, r])) };
  }

  function announce(wid: string, cid: string, user: User, result: StoreResult) {
    if (!result.changed.length) return;
    hub.publish({
      type: 'collection.changed',
      workspaceId: wid,
      collectionId: cid,
      name: result.summary.name,
      version: result.summary.version,
      by: { id: user.id, name: user.name },
      items: result.changed,
    });
  }

  /**
   * Uploads a whole collection: the items replace what the server has. Items
   * that did not change keep their version; changed and new ones get the
   * collection's next version; items left out become tombstones.
   */
  app.put('/api/workspaces/:wid/collections/:cid', async (req) => {
    const user = await requireUser(req);
    const { wid, cid } = req.params as { wid: string; cid: string };
    await requireRole(wid, user, 'editor');
    if (!isId(cid)) throw badRequest('The collection id must be a UUID');
    const list = checkStorable(((req.body ?? {}) as { items?: unknown }).items, cid);
    const root = list.find((i) => i.kind === 'collection')!;
    const result = await db.tx(async (q) => {
      await q.query('insert into collections (workspace_id, id, name, updated_by) values ($1, $2, $3, $4) on conflict do nothing', [wid, cid, root.name, user.id]);
      const locked = (await lockCollection(q, wid, cid))!;
      return storeCollection(q, wid, cid, user, list, locked.existing, locked.version);
    });
    announce(wid, cid, user, result);
    return result.summary;
  });

  /**
   * Item-level changes (M11b): `put` items replace (or add) theirs by id;
   * `delete` removes items with everything inside them (a folder's requests,
   * a request's examples). Last writer wins per item. The whole collection is
   * checked after the change, exactly like an upload, so it always stays
   * storable. Returns the collection and what changed.
   */
  async function changeItems(req: FastifyRequest, put: unknown, del: unknown) {
    const user = await requireUser(req);
    const { wid, cid } = req.params as { wid: string; cid: string };
    await requireRole(wid, user, 'editor');
    if (!isId(cid)) throw notFound('No such collection in this workspace');
    if (put !== undefined && !Array.isArray(put)) throw badRequest('put must be a list of items');
    if (del !== undefined && (!Array.isArray(del) || del.some((d) => typeof d !== 'string'))) throw badRequest('delete must be a list of item ids');
    const puts = (put ?? []) as SyncItem[];
    const dels = (del ?? []) as string[];
    if (!puts.length && !dels.length) throw badRequest('Nothing to change: send put and/or delete');
    const result = await db.tx(async (q) => {
      const locked = await lockCollection(q, wid, cid);
      if (!locked) throw notFound('No such collection in this workspace. Upload it first.');
      const current = new Map<string, SyncItem>();
      for (const r of locked.existing.values()) if (!r.deleted_at) current.set(r.id, bare(toItem(r)));
      for (const it of puts) {
        if (!it || typeof it !== 'object' || !isId((it as SyncItem).id)) throw badRequest('Every item to put needs a valid id', 'invalid_items');
        current.set(it.id, bare(it));
      }
      for (const id of dels) {
        if (id === cid) throw badRequest("The collection item itself can't be deleted (delete the collection instead)");
        if (!current.has(id)) continue; // already gone: deleting twice is fine
        // The item and everything under it.
        const doomed = new Set([id]);
        for (let grew = true; grew; ) {
          grew = false;
          for (const it of current.values()) {
            if (it.parentId && doomed.has(it.parentId) && !doomed.has(it.id)) {
              doomed.add(it.id);
              grew = true;
            }
          }
        }
        for (const d of doomed) current.delete(d);
      }
      const list = checkStorable([...current.values()], cid);
      return storeCollection(q, wid, cid, user, list, locked.existing, locked.version);
    });
    announce(wid, cid, user, result);
    return { collection: result.summary, changed: result.changed };
  }

  app.patch('/api/workspaces/:wid/collections/:cid/items', async (req) => {
    const b = (req.body ?? {}) as { put?: unknown; delete?: unknown };
    return changeItems(req, b.put, b.delete);
  });

  app.put('/api/workspaces/:wid/collections/:cid/items/:id', async (req) => {
    const { id } = req.params as { id: string };
    const item = ((req.body ?? {}) as { item?: SyncItem }).item;
    if (!item || item.id !== id) throw badRequest('Send { item } with the id in the URL');
    return changeItems(req, [item], undefined);
  });

  app.delete('/api/workspaces/:wid/collections/:cid/items/:id', async (req) => changeItems(req, undefined, [(req.params as { id: string }).id]));

  app.get('/api/workspaces/:wid/collections/:cid', async (req) => {
    const user = await requireUser(req);
    const { wid, cid } = req.params as { wid: string; cid: string };
    await requireRole(wid, user, 'viewer');
    const [col] = isId(cid) ? await collections(db, wid, cid) : [];
    if (!col) throw notFound('No such collection in this workspace');
    const rows = await db.query<ItemRow>(
      `select ${ITEM_COLUMNS} from items i left join users u on u.id = i.updated_by
        where i.workspace_id = $1 and i.collection_id = $2 and i.deleted_at is null order by i.parent_id nulls first, i.sort, i.file_name`,
      [wid, cid],
    );
    return { collection: col, items: rows.map(toItem) };
  });

  /** What changed after `since` (a collection version), deletions included: for clients that keep a copy. */
  app.get('/api/workspaces/:wid/collections/:cid/changes', async (req) => {
    const user = await requireUser(req);
    const { wid, cid } = req.params as { wid: string; cid: string };
    await requireRole(wid, user, 'viewer');
    const since = Number((req.query as Record<string, unknown>).since ?? 0);
    if (!Number.isInteger(since) || since < 0) throw badRequest('since must be a collection version (a whole number)');
    const [col] = isId(cid) ? await collections(db, wid, cid) : [];
    if (!col) throw notFound('No such collection in this workspace');
    const rows = await db.query<ItemRow>(
      `select ${ITEM_COLUMNS} from items i left join users u on u.id = i.updated_by where i.workspace_id = $1 and i.collection_id = $2 and i.version > $3 order by i.version, i.id`,
      [wid, cid, since],
    );
    return { collection: col, items: rows.map(toItem) };
  });

  app.delete('/api/workspaces/:wid/collections/:cid', async (req) => {
    const user = await requireUser(req);
    const { wid, cid } = req.params as { wid: string; cid: string };
    await requireRole(wid, user, 'editor');
    if (!isId(cid)) throw notFound('No such collection in this workspace');
    const rows = await db.query('delete from collections where workspace_id = $1 and id = $2 returning id', [wid, cid]);
    if (!rows.length) throw notFound('No such collection in this workspace');
    hub.publish({ type: 'collection.deleted', workspaceId: wid, collectionId: cid, by: { id: user.id, name: user.name } });
    return { ok: true };
  });

  // ---------- team runs (M12) ----------

  /** Runs kept per collection; older ones are deleted when a new one comes in. */
  const RUNS_KEPT = 200;
  const RUN_MAX_BYTES = 2 * 1024 * 1024;

  interface RunRow {
    id: string;
    user_id: string | null;
    user_name: string;
    created_at: Date;
    run: SharedRun;
  }
  const toTeamRun = (r: RunRow, withResults: boolean) => ({
    id: r.id,
    by: { id: r.user_id ?? '', name: r.user_name },
    createdAt: iso(r.created_at),
    run: withResults ? r.run : { ...r.run, results: [] },
  });

  async function requireCollection(wid: string, cid: string): Promise<void> {
    const [col] = isId(cid) ? await db.query('select 1 from collections where workspace_id = $1 and id = $2', [wid, cid]) : [];
    if (!col) throw notFound('No such collection in this workspace');
  }

  /** Shares a run. Any member may, viewers too: running changes nothing in the collection. */
  app.post('/api/workspaces/:wid/collections/:cid/runs', async (req) => {
    const user = await requireUser(req);
    const { wid, cid } = req.params as { wid: string; cid: string };
    await requireRole(wid, user, 'viewer');
    await requireCollection(wid, cid);
    const run = ((req.body ?? {}) as { run?: unknown }).run;
    const reason = invalidSharedRun(run);
    if (reason) throw badRequest(`Not a run summary: ${reason}`, 'invalid_run');
    const text = JSON.stringify(run);
    if (Buffer.byteLength(text) > RUN_MAX_BYTES) throw badRequest('The run summary is too large', 'invalid_run');
    if (text.includes('\\u0000')) throw badRequest('Text with a NUL character can not be stored', 'invalid_run');
    const id = uuidv7();
    const [row] = await db.query<RunRow>(
      `insert into runs (id, workspace_id, collection_id, user_id, user_name, run) values ($1, $2, $3, $4, $5, $6::json)
       returning id, user_id, user_name, created_at, run`,
      [id, wid, cid, user.id, user.name || user.email, text],
    );
    await db.query(
      `delete from runs where workspace_id = $1 and collection_id = $2 and id not in
         (select id from runs where workspace_id = $1 and collection_id = $2 order by created_at desc, id desc limit ${RUNS_KEPT})`,
      [wid, cid],
    );
    hub.publish({ type: 'run.added', workspaceId: wid, collectionId: cid, run: toTeamRun(row, false) });
    return toTeamRun(row, true);
  });

  /** Newest first, without each run's results (the detail has them). */
  app.get('/api/workspaces/:wid/collections/:cid/runs', async (req) => {
    const user = await requireUser(req);
    const { wid, cid } = req.params as { wid: string; cid: string };
    await requireRole(wid, user, 'viewer');
    await requireCollection(wid, cid);
    const limit = Math.min(RUNS_KEPT, Math.max(1, Number((req.query as Record<string, unknown>).limit ?? 50) || 50));
    const rows = await db.query<RunRow>(
      `select id, user_id, user_name, created_at, run from runs where workspace_id = $1 and collection_id = $2 order by created_at desc, id desc limit ${limit}`,
      [wid, cid],
    );
    return rows.map((r) => toTeamRun(r, false));
  });

  app.get('/api/workspaces/:wid/collections/:cid/runs/:rid', async (req) => {
    const user = await requireUser(req);
    const { wid, cid, rid } = req.params as { wid: string; cid: string; rid: string };
    await requireRole(wid, user, 'viewer');
    await requireCollection(wid, cid);
    const [row] = isId(rid)
      ? await db.query<RunRow>('select id, user_id, user_name, created_at, run from runs where workspace_id = $1 and collection_id = $2 and id = $3', [wid, cid, rid])
      : [];
    if (!row) throw notFound('No such run');
    return toTeamRun(row, true);
  });

  // ---------- live updates ----------

  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  app.register(async (scope) => {
    scope.get('/api/ws', { websocket: true }, async (socket, req) => {
      const user = await userFor(bearer(req));
      if (!user) {
        socket.close(4001, 'Sign in first');
        return;
      }
      const client = hub.add(socket, user.id);
      socket.on('close', () => {
        locks.releaseOwner(client);
        announcePresence(presence.clear(client));
      });
      const send = (msg: unknown) => socket.send(JSON.stringify(msg));
      send({ type: 'hello', user });
      socket.on('message', async (raw) => {
        let msg: { type?: string; workspaceId?: string; id?: string; collectionId?: string | null; itemId?: string | null };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return send({ type: 'error', message: 'Messages must be JSON' });
        }
        try {
          if (msg.type === 'subscribe' && typeof msg.workspaceId === 'string') {
            if (!(await membership(db, msg.workspaceId, user.id))) throw notFound('No such workspace');
            hub.subscribe(client, msg.workspaceId);
            send({ type: 'subscribed', workspaceId: msg.workspaceId, id: msg.id });
            send({ type: 'locks', workspaceId: msg.workspaceId, locks: locks.inWorkspace(msg.workspaceId).map(({ expiresAt: _e, ...l }) => l) });
            send({ type: 'presence', workspaceId: msg.workspaceId, collections: presence.inWorkspace(msg.workspaceId) });
          } else if (msg.type === 'view' && typeof msg.workspaceId === 'string') {
            // What this app shows now: a request (itemId), the collection (itemId null), or nothing (collectionId null).
            if (msg.collectionId === null || msg.collectionId === undefined) {
              announcePresence(presence.clear(client, msg.workspaceId));
            } else {
              if (!isId(msg.collectionId) || (msg.itemId !== null && msg.itemId !== undefined && !isId(msg.itemId))) throw badRequest('collectionId and itemId must be ids');
              if (!(await membership(db, msg.workspaceId, user.id))) throw notFound('No such workspace');
              announcePresence(presence.set(client, { userId: user.id, name: user.name }, { workspaceId: msg.workspaceId, collectionId: msg.collectionId!, itemId: msg.itemId ?? null }));
            }
            send({ type: 'viewed', id: msg.id });
          } else if ((msg.type === 'lock' || msg.type === 'unlock') && typeof msg.workspaceId === 'string' && isId(msg.collectionId) && isId(msg.itemId)) {
            if (msg.type === 'unlock') {
              locks.release(user.id, msg.workspaceId, msg.collectionId!, msg.itemId!);
              send({ type: 'unlocked', itemId: msg.itemId, id: msg.id });
            } else {
              // Taking a lock needs edit rights, like saving does.
              await requireRole(msg.workspaceId, user, 'editor');
              const res = locks.acquire(client, msg.workspaceId, msg.collectionId!, msg.itemId!, { userId: user.id, name: user.name });
              send(res.ok ? { type: 'lock.ok', itemId: msg.itemId, expiresAt: res.expiresAt, id: msg.id } : { type: 'lock.denied', itemId: msg.itemId, holder: res.holder, id: msg.id });
            }
          } else if (msg.type === 'unsubscribe' && typeof msg.workspaceId === 'string') {
            hub.unsubscribe(client, msg.workspaceId);
            announcePresence(presence.clear(client, msg.workspaceId));
            send({ type: 'unsubscribed', workspaceId: msg.workspaceId, id: msg.id });
          } else if (msg.type === 'ping') {
            send({ type: 'pong', id: msg.id });
          } else {
            send({ type: 'error', message: `Unknown message type ${JSON.stringify(msg.type)}`, id: msg.id });
          }
        } catch (err) {
          send({ type: 'error', message: (err as Error).message, id: msg.id });
        }
      });
    });
  });

  const out = app as unknown as FastifyInstance & { hub: Hub };
  out.hub = hub;
  return out;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
export type { FastifyReply };
