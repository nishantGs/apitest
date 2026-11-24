import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'undici';
import { SyncError, type SyncClient } from '../../../packages/core/src/sync/client.js';
import type { Mail } from '../src/mail.js';
import { startFakeOidc, type FakeOidc } from './fake-oidc.mjs';
import { startServer, type TestServer } from './helpers.js';

/*
 * M11c, sharing like Postman: every account has "My Workspace" (only its
 * owner), invitations go out by email, and accounts with a proven email are
 * added without a link.
 */

let idp: FakeOidc;
let s: TestServer;
let owner: SyncClient;
const sent: Mail[] = [];
let failMail = false;
const RETURN = 'http://127.0.0.1:53682/signed-in';

beforeAll(async () => {
  idp = await startFakeOidc();
  s = await startServer(
    { oidc: [{ id: 'corp', name: 'Corp SSO', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }] },
    {
      mailer: {
        async send(mail) {
          if (failMail) throw new Error('connection refused');
          sent.push(mail);
        },
      },
    },
  );
  owner = s.client();
  await owner.register({ email: 'olivia@example.com', password: 'correct horse battery', name: 'Olivia' });
}, 60_000);
afterAll(async () => {
  await s?.close();
  await idp?.close();
});

/** Signs in through the fake provider as `idp.user` (browser redirects walked by hand). */
async function oidcClient(): Promise<SyncClient> {
  let url = `${s.baseUrl}/api/auth/oidc/corp/start?returnTo=${encodeURIComponent(RETURN)}`;
  for (let hop = 0; hop < 5; hop++) {
    const res = await request(url);
    await res.body.dump();
    url = String(res.headers.location);
    if (url.startsWith(RETURN)) {
      const q = new URL(url).searchParams;
      if (q.get('error')) throw new Error(q.get('error')!);
      const c = s.client();
      await c.exchangeOidcCode(q.get('code')!);
      return c;
    }
  }
  throw new Error('too many redirects');
}

const lastMailTo = (to: string) => [...sent].reverse().find((m) => m.to === to);

describe('M11c: My Workspace', () => {
  it('every account has exactly one, listed first, made on first use', async () => {
    const first = await owner.listWorkspaces();
    const again = await owner.listWorkspaces();
    expect(first.filter((w) => w.personal)).toHaveLength(1);
    expect(first[0]).toMatchObject({ name: 'My Workspace', role: 'owner', personal: true });
    expect(again.map((w) => w.id)).toEqual(first.map((w) => w.id));
    // me() lists it too, and the detail says it is personal.
    expect((await owner.me()).workspaces[0].id).toBe(first[0].id);
    expect((await owner.getWorkspace(first[0].id)).workspace.personal).toBe(true);
  });

  it('is only for its owner: no invitations, role changes or deleting', async () => {
    const mine = (await owner.listWorkspaces()).find((w) => w.personal)!;
    await expect(owner.invite(mine.id, 'someone@example.com', 'editor')).rejects.toMatchObject({ status: 409, code: 'personal_workspace' });
    await expect(owner.deleteWorkspace(mine.id)).rejects.toMatchObject({ status: 409, code: 'personal_workspace' });
    const me = (await owner.me()).user;
    await expect(owner.setMemberRole(mine.id, me.id, 'viewer')).rejects.toMatchObject({ status: 409 });
    // Team workspaces are not personal.
    const team = await owner.createWorkspace('Payments team');
    expect(team.personal).toBeUndefined();
  });
});

describe('M11c: invitations by email', () => {
  it('emails the invitation with the link; the server says it can', async () => {
    const providers = await request(`${s.baseUrl}/api/auth/providers`).then((r) => r.body.json() as Promise<{ email: boolean }>);
    expect(providers.email).toBe(true);
    const team = await owner.createWorkspace('Orders team');
    const res = await owner.invite(team.id, 'Pat@Example.com', 'viewer');
    expect(res).toMatchObject({ added: false, emailed: true });
    if (res.added) throw new Error('expected an invitation');
    const mail = lastMailTo('pat@example.com')!;
    expect(mail.subject).toBe('Olivia shared “Orders team” with you on apitest');
    expect(mail.text).toContain(res.url);
    expect(mail.html).toContain(res.url);
    expect(mail.text).toContain('a viewer');
  });

  it('a failed email still makes the invitation and says why', async () => {
    const team = await owner.createWorkspace('Mail down');
    failMail = true;
    try {
      const res = await owner.invite(team.id, 'quinn@example.com', 'editor');
      expect(res).toMatchObject({ added: false, emailed: false });
      expect(res.emailError).toMatch(/connection refused.*Send the link yourself/);
      if (!res.added) expect(res.url).toContain('/invite/');
    } finally {
      failMail = false;
    }
    expect((await owner.getWorkspace(team.id)).members).toHaveLength(1);
  });
});

describe('M11c: proven emails join without a link', () => {
  it('a pending invitation is accepted when a verified Google user signs up', async () => {
    const team = await owner.createWorkspace('Search team');
    await owner.invite(team.id, 'ravi@example.com', 'editor');
    idp.user = { sub: 'ravi-1', email: 'ravi@example.com', email_verified: true, name: 'Ravi' };
    const ravi = await oidcClient();
    const list = await ravi.listWorkspaces();
    expect(list.map((w) => [w.name, w.role])).toEqual([
      ['My Workspace', 'owner'],
      ['Search team', 'editor'],
    ]);
    // And the next workspace shares to him at once, with a notice instead of a link.
    const other = await owner.createWorkspace('Billing team');
    const res = await owner.invite(other.id, 'RAVI@example.com', 'viewer');
    expect(res).toMatchObject({ added: true, emailed: true, member: { email: 'ravi@example.com', role: 'viewer' } });
    expect(lastMailTo('ravi@example.com')!.text).toContain('added you to the workspace "Billing team"');
    expect((await ravi.listWorkspaces()).map((w) => w.name)).toContain('Billing team');
    expect((await owner.listInvitations(other.id)).filter((i) => !i.acceptedAt)).toHaveLength(0);
  });

  it('an unverified password account needs the link; using it proves the email', async () => {
    const team = await owner.createWorkspace('Infra team');
    const inv = await owner.invite(team.id, 'sam@example.com', 'editor');
    if (inv.added) throw new Error('expected an invitation');
    // Sam signs up without the link (allowed: there is an invitation for the address) …
    const sam = s.client();
    await sam.register({ email: 'sam@example.com', password: 'sams password' });
    // … but doesn't get in without it: the address isn't proven.
    expect((await sam.listWorkspaces()).map((w) => w.name)).toEqual(['My Workspace']);
    // A second invitation can't add him directly either.
    const other = await owner.createWorkspace('Infra two');
    expect(await owner.invite(other.id, 'sam@example.com', 'viewer')).toMatchObject({ added: false });
    // The link works; after that his email counts as proven.
    await sam.acceptInvitation(inv.url);
    const third = await owner.createWorkspace('Infra three');
    expect(await owner.invite(third.id, 'sam@example.com', 'viewer')).toMatchObject({ added: true });
    // The pending one for "Infra two" is accepted on his next sign-in (list).
    expect((await sam.listWorkspaces()).map((w) => w.name).sort()).toEqual(['Infra team', 'Infra three', 'Infra two', 'My Workspace']);
  });

  it('an unverified Google email is not trusted', async () => {
    const team = await owner.createWorkspace('Risky team');
    await owner.invite(team.id, 'uma@example.com', 'editor');
    idp.user = { sub: 'uma-1', email: 'uma@example.com', email_verified: false };
    const uma = await oidcClient();
    expect((await uma.listWorkspaces()).map((w) => w.name)).toEqual(['My Workspace']);
  });

  it('inviting a member again is refused', async () => {
    const team = await owner.createWorkspace('Again team');
    const me = (await owner.me()).user;
    await expect(owner.invite(team.id, me.email, 'editor')).rejects.toBeInstanceOf(SyncError);
  });
});
