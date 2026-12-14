# Free hosting: Render + Neon, and the installer

This puts the sync server online for free, so people can sign in with **Google** or **Microsoft** and collaborate. It then builds the Windows installer with that server built in, so people only see **Sign in**.

| Piece | Free service | What the free plan gives |
| --- | --- | --- |
| Sync server | [Render](https://render.com) web service (Docker) | HTTPS address `https://<name>.onrender.com`, 750 hours a month (enough for one service always on). **Sleeps after 15 minutes without traffic**; the next request wakes it in about a minute. |
| Database | [Neon](https://neon.tech) Postgres | 0.5 GB, kept indefinitely (Render's own free Postgres is deleted after 30 days, so it's not used). |
| Installer | GitHub Actions + Releases | Builds `apitest-setup-<version>.exe` on every `v*` tag. |

Neither needs a credit card. For a team that uses it all day, the sleep doesn't matter much: an open app keeps a WebSocket connected. After a quiet night, the first sign-in or sync of the day waits until the server is awake.

## 1. Database (Neon)

1. Sign up at neon.tech and create a project (pick the region closest to your team, and Postgres 16 or newer).
2. **Connect** → copy the connection string. Turn **Connection pooling off**, so you get the direct address (no `-pooler` in the host name). It looks like
   `postgresql://neondb_owner:…@ep-xxxx.eu-central-1.aws.neon.tech/neondb?sslmode=require`

The server creates its tables itself on first start.

## 2. Server (Render)

1. Sign up at render.com **with GitHub** and allow it to see this repository (private repositories work).
2. **New → Blueprint**, pick the repository. Render reads `render.yaml` and proposes the service `apitest-server` on the free plan.
3. Fill in `DATABASE_URL` with the Neon string. Leave the Google and Microsoft values empty for now (steps 3 and 4) and create the service.
4. When the deploy is live, open `https://<name>.onrender.com/api/health` (the address is on the service's page). It answers `{"ok":true,…}`.

`APITEST_PUBLIC_URL` is not needed: the server uses the address Render gives it (`RENDER_EXTERNAL_URL`). Set it only if you add your own domain (Render → Settings → Custom Domains, also free).

Every push that changes `apps/server` or `packages/core` redeploys the server.

## 3. Sign in with Google

1. console.cloud.google.com → create a project (e.g. "apitest").
2. **APIs & Services → OAuth consent screen** (Google Auth Platform): user type **External**, app name "apitest", your support email. Scopes: only the basic `openid`, `email` and `profile`, which need no Google review. Then **Publish app** (In production), otherwise only listed test users can sign in.
3. **Credentials → Create credentials → OAuth client ID** → **Web application**. Under *Authorized redirect URIs* add
   `https://<name>.onrender.com/api/auth/oidc/google/callback`
4. Copy the client ID and secret into Render → the service → **Environment**: `APITEST_GOOGLE_CLIENT_ID`, `APITEST_GOOGLE_CLIENT_SECRET`. Save; Render restarts the server.

## 4. Sign in with Microsoft (work accounts)

1. entra.microsoft.com (any Microsoft account can open a free Entra tenant) → **App registrations → New registration**.
2. Name "apitest". Supported account types: **Accounts in any organizational directory** (any company's work or school account). To allow personal Outlook/Hotmail accounts too, pick the option that includes personal accounts and set `APITEST_MICROSOFT_TENANT=common` on Render.
3. Redirect URI: platform **Web**, `https://<name>.onrender.com/api/auth/oidc/microsoft/callback`.
4. **Certificates & secrets → New client secret** (up to 24 months; put a reminder in your calendar to renew it). Copy the **Value** right away.
5. On Render: `APITEST_MICROSOFT_CLIENT_ID` = the *Application (client) ID* from the Overview page, `APITEST_MICROSOFT_CLIENT_SECRET` = the secret value.

Microsoft doesn't mark emails as verified the way Google does, so a Microsoft user invited to a workspace joins through the invitation link (copy it from the app and send it). Google users who already signed in once are added at once.

## 5. The first account

Signup is `invite`: **the first account on the server can sign up freely, everyone after that needs an invitation.** So right after the server is up, open the app, Account → Sign in with Google (or Microsoft) yourself. Then share a collection, or create a workspace, and invite your team from the Share dialog. With no SMTP set up, the app shows the invitation link: send it on Teams, Slack or email.

## 6. The installer

**With GitHub Actions (recommended).**
1. GitHub → the repository → **Settings → Secrets and variables → Actions → Variables** → New: `APITEST_SERVER` = `https://<name>.onrender.com`.
2. Raise `version` in `apps/desktop/package.json`, commit and push, then tag:
   ```powershell
   git tag v0.1.0; git push origin v0.1.0
   ```
3. The **Release** workflow builds `apitest-setup-<version>.exe` and attaches it to a GitHub release. (Actions → Release → *Run workflow* builds it without a release; download it from the run's artifacts.)

The repository is private, so only people with access to it can download from its releases. To give the installer to others, download it once and share it through OneDrive, Google Drive or Teams, or make a separate public repository just for releases.

**On this machine.**
```powershell
$env:MAIN_VITE_APITEST_SERVER = 'https://<name>.onrender.com'; npm run build; npm run desktop:dist
```
The installer is `apps/desktop/release/apitest-setup-<version>.exe`.

**Installing.** The installer isn't code-signed, so Windows SmartScreen says "Windows protected your PC" the first time: **More info → Run anyway**. It installs for the current user without admin rights (or for everyone, if chosen). There's no auto-update: install a newer setup over the old one; collections and settings stay.

## Limits of the free setup

- Wake-up delay after 15 idle minutes (see above). Presence and edit locks are in the server's memory, so they reset when it sleeps or redeploys. Collections, workspaces and accounts are in Neon and are kept.
- Neon free: 0.5 GB of storage, plenty for collections (no response bodies are stored). Run history keeps the last 200 runs per collection.
- If the team outgrows it: Render's paid plan ($7/month) removes the sleep; or move to a small VPS with `deploy/docker-compose.yml` (see `deploy/README.md`) and point the app at the new address. Data moves with `pg_dump` from Neon.
