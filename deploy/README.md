# Self-hosting the apitest sync server

The sync server gives a team **shared workspaces**. A workspace holds collections, members and roles. Each company runs its own server; there is no central apitest service. **Secrets and local values never reach the server**: they stay in each person's `.apitest/` folder.

The server is `apps/server` (Node, Fastify, PostgreSQL, WebSocket). This folder runs it with Docker Compose, next to PostgreSQL and Caddy (automatic HTTPS).

> Status (M11 done): the desktop app signs in (email/password, "Sign in with Google" and other providers), creates and joins workspaces, invites people, and keeps shared collections in sync by itself: each save goes up as that one item, teammates' saves arrive within a second or two, and a request someone is editing is locked for everyone else (with their name). Changes made offline are sent later.

## Run it with Docker Compose

You need a machine with Docker, a DNS name pointing at it, and ports 80 and 443 open.

```bash
cd deploy
cp .env.example .env          # set APITEST_DOMAIN and POSTGRES_PASSWORD at least
docker compose up -d --build
docker compose logs -f server # "apitest server starting"
```

Open `https://<your domain>/api/health`. It should answer `{"ok":true,...}`.

**The first account** made on a new server becomes possible without an invitation. Create it right away; that person creates the first workspace and invites the others. With `APITEST_SIGNUP=invite` (the default), everyone after that needs an invitation. `open` lets anyone who can reach the server sign up.

**Sign-in with Google, Microsoft or another OpenID Connect provider** is optional. Fill in the client id and secret in `.env`. Register `https://<your domain>/api/auth/oidc/<google|microsoft|id>/callback` as the redirect URI with the provider. A provider-verified email joins an existing account with that email; otherwise the same signup rules apply as for passwords.

## Without Docker

```bash
npm install && npm run build
# Embedded database (PGlite) in ./data: no PostgreSQL needed. Fine for trying it or a small team.
APITEST_PGLITE_DIR=./data APITEST_PUBLIC_URL=http://localhost:3000 node apps/server/dist/index.js
# Or a PostgreSQL you run yourself:
DATABASE_URL=postgres://user:pass@host:5432/apitest node apps/server/dist/index.js
```

Put it behind HTTPS (Caddy, nginx, IIS) before people use it over a network. Tokens and passwords travel in requests.

## Settings (environment variables)

| Variable | Default | |
| --- | --- | --- |
| `DATABASE_URL` | | PostgreSQL connection string. Without it: PGlite. |
| `APITEST_PGLITE_DIR` | | Folder for the embedded database. Without it (and without `DATABASE_URL`) data lives in memory only. |
| `APITEST_PUBLIC_URL` | `http://localhost:<PORT>` | How people reach the server. Used in OIDC redirects and invitation links. |
| `APITEST_SIGNUP` | `invite` | `invite` or `open`. |
| `APITEST_GOOGLE_CLIENT_ID` / `_SECRET` | | Sign in with Google. |
| `APITEST_MICROSOFT_CLIENT_ID` / `_SECRET` / `_TENANT` | tenant `organizations` | Sign in with Microsoft. |
| `APITEST_OIDC_PROVIDERS` | | JSON list of other OIDC providers: `[{"id","name","issuer","clientId","clientSecret"}]`. |
| `APITEST_OIDC_RETURN_URLS` | | Extra URL prefixes an OIDC sign-in may return to (comma separated). Loopback and the public URL always may. |
| `APITEST_MAX_UPLOAD_MB` | `50` | Largest collection upload. |
| `APITEST_SESSION_DAYS` | `30` | How long a sign-in lasts. |
| `PORT`, `HOST`, `LOG_LEVEL` | `3000`, `0.0.0.0`, `info` | |

## Backups and upgrades

```bash
docker compose exec postgres pg_dump -U apitest apitest > apitest-$(date +%F).sql   # backup
git pull && docker compose up -d --build                                             # upgrade
```

The server applies database migrations itself when it starts.

## API

JSON over HTTPS. Sign in, then send `Authorization: Bearer <token>`.

| | |
| --- | --- |
| `POST /api/auth/register` `{email, password, name?, inviteToken?}` | → `{user, token}` |
| `POST /api/auth/login` `{email, password}` | → `{user, token}`. 10 tries per 10 minutes per address. |
| `POST /api/auth/logout` | Ends this session. |
| `GET /api/auth/providers` | Password, signup mode, OIDC providers. |
| `GET /api/auth/oidc/<id>/start?returnTo=<url>` | Sign in with a provider. Returns to `<url>?code=…` (or `?error=…`). |
| `POST /api/auth/oidc/exchange` `{code}` | → `{user, token}` |
| `POST /api/auth/oidc/<id>/app-start` | For apps: → `{url, pollToken, expiresAt}`. Open `url` in the browser; the browser ends on `/signed-in`. Nothing listens on the user's machine. |
| `POST /api/auth/oidc/poll` `{pollToken}` | → `{status: "pending"}` until the browser is done, then `{status: "done", user, token}` once. 403 `sign_in_failed` with the reason, 410 when expired (10 minutes). |
| `GET /api/me` | You and your workspaces. |
| `POST /api/workspaces` `{name}`, `GET /api/workspaces` | Create (you are its owner) / list yours. |
| `GET` / `PATCH` / `DELETE /api/workspaces/<id>` | Details with members and collections / rename / delete (owners). |
| `PATCH` / `DELETE /api/workspaces/<id>/members/<userId>` | Change a role / remove (owners; anyone may leave). A workspace always keeps one owner. |
| `POST /api/workspaces/<id>/invitations` `{email, role}` | → `{invitation, token, url}` (owners). The link is valid for 7 days, for that email only. |
| `GET /api/invitations/<token>`, `POST /api/invitations/<token>/accept` | Look at / accept an invitation. |
| `GET /api/workspaces/<id>/collections` | Collections in the workspace. |
| `PUT /api/workspaces/<id>/collections/<collectionId>` `{items}` | Upload a whole collection (editors and owners). Unchanged items keep their version. |
| `GET /api/workspaces/<id>/collections/<collectionId>` | → `{collection, items}` |
| `PATCH …/collections/<collectionId>/items` `{put?: [items], delete?: [ids]}` | Change single items (editors and owners): `put` replaces or adds items by id, `delete` removes items with everything inside them. Last writer wins per item; the whole collection is checked afterwards like an upload. → `{collection, changed}`. |
| `PUT` / `DELETE …/collections/<collectionId>/items/<itemId>` | One item: `PUT {item}` saves it, `DELETE` removes it (and what is inside it). |
| `GET …/collections/<collectionId>/changes?since=<version>` | Items changed after a version, deletions included. |
| `DELETE …/collections/<collectionId>` | Delete it from the workspace. |
| `GET /api/ws` (WebSocket) | Send `{"type":"subscribe","workspaceId":…}`; get the current `locks`, then `collection.changed` (with the `items` it touched), `collection.deleted`, `lock.changed`, `members.changed`, `workspace.changed`, `workspace.removed` events. |
| Edit locks (over the WebSocket) | `{"type":"lock","workspaceId","collectionId","itemId"}` → `lock.ok` (yours for 60 s; send it again to renew) or `lock.denied` with the holder. `{"type":"unlock",…}` releases it; closing the connection releases all of its locks. Editors and owners only. While someone else holds a lock, saves, deletes and uploads that would change that item are refused with **423** `locked` ("Ada is editing "Login" right now"). Locks live in the server's memory (one process). |

**Roles.** Viewers read. Editors also upload and delete collections. Owners also manage members, invitations and the workspace.

**Collections as items.** A collection is stored as one row per item: collection, folder, request, environment, saved example, or file. Each item is keyed by its id (the id in its YAML), with an explicit parent and sort order. `packages/core/src/sync/items.ts` converts a collection folder to items and back (`collectionToItems`, `writeItemsToFolder`), with the same safety rules as the apitest bundle export. Secret variables are sent without their value, and nothing from `.apitest/` is ever included.
