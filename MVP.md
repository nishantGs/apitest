# apitest MVP spec

The MVP combines Phase 1 (the desktop app), v1.1 and v1.2 into one release. It is local-first: one person needs no server. Teams can share workspaces inside the app through a self-hosted sync server (M10–M12), which is part of this release. The data model is designed so that this needs no file migration and no engine rewrite.

Read with `CLAUDE.md`, which covers the architecture and decisions that are already settled.

---

## 1. Scope

### In the MVP
| Area | Features |
|---|---|
| Desktop app | Collection sidebar, request editor, response viewer, runner panel, history, settings |
| Variables | Global, collection and environment variables (with shared and local values), secrets, autocomplete, highlighting of unresolved variables |
| Saved responses | Save a response as a named example, save the response body to a file, keep the last response for each request |
| Auth | None, inherit, Bearer, Basic, API key, OAuth2 (client credentials; authorization code with PKCE) |
| Scripts | Sandboxed JavaScript that runs before the request and after the response, at collection, folder and request level |
| Running | Collection and folder runs, data-driven runs (CSV/JSON), iterations, delays, retries, bail |
| Network | Cookie storage, HTTP/HTTPS proxy, option to skip TLS verification, client certificates, timeouts |
| Output | JUnit, JSON and HTML reports; code snippets (cURL, JS fetch, Python requests, C# HttpClient, Go) |
| Import | Postman v2.1 and Swagger/OpenAPI. **Being built separately**; see §7 for what it must output |
| CLI | Everything above, headless |

### Collaboration
- **Shared workspaces inside the app (M10–M12):** a team opens the same workspace from the app, sees each other's changes live, with roles. It runs on a sync server the company hosts itself (Docker). This is part of the MVP and the release comes after it (§8, option B).
- **Postman-style sharing (M11c):** the company's server is built into the installer, so people only sign in; every account has "My Workspace"; a **Share** button on the collection; invitations go out by email; shared collections are listed in the sidebar and open with one click (§8, "Sharing like Postman").
- **Through git (M9):** a smaller alternative for teams that keep collections in a repository (§8, option A).

### Later (v2)
Comments, GraphQL, WebSocket, gRPC, mock server, contract tests, OS keychain. §8 explains how the MVP prepares for collaboration.

---

## 2. Collaboration-ready decisions (build these into the MVP now)

1. **Stable IDs.** Every collection, folder, request, environment and example gets an `id` (UUID v7, which sorts by time) when it is created, and it never changes. Renaming or moving a file keeps the ID. A sync server merges by ID, not by path.
2. **Shared and local values.** Variables have a *shared value* (stored in files, committed to git, synced later) and a *local value* (stored on this machine only, never committed or synced). Secrets are only ever local. This is the most important rule for team use. Get it right now.
3. **Storage interface.** The UI and runner only talk to a `WorkspaceStore` interface (§6). The MVP has one implementation, `FileStore` (YAML on disk). A `RemoteStore` (HTTP plus WebSocket to a sync server) can be added later without UI changes.
4. **Format version.** `collection.yaml` gets `formatVersion: 1`. Loaders migrate older versions in memory and on save.
5. **Change events.** `FileStore` emits typed events (`request.updated`, `env.updated`, ...) when files change on disk (chokidar). The UI already reacts to these, so live updates from teammates later arrive through the same path.
6. **No secrets in shared files.** Sending a request never writes local values, cookies, tokens or history into collection files.

---

## 3. Variables

### Scopes, highest priority first
1. **Runtime**: set by scripts (`at.variables.set`) or by `extract`. Lasts for one send or one run.
2. **Data row**: current row of the CSV/JSON data file in a data-driven run.
3. **CLI `--var`** overrides.
4. **Environment**: the active environment's local value if set, otherwise its shared value.
5. **Collection**: local value if set, otherwise shared value.
6. **Global**: per machine, in the app settings. Not shared.

Dynamic variables stay as they are: `{{$uuid}}`, `{{$timestamp}}`, `{{$isoTimestamp}}`, `{{$randomInt}}`, `{{$env.NAME}}`. Add `{{$randomEmail}}`, `{{$randomString}}` and `{{$date:YYYY-MM-DD}}`.

### File format

```yaml
# environments/staging.yaml   (shared, committed)
id: 0193f2c1-...
name: staging
variables:
  - key: baseUrl
    value: https://staging.example.com
  - key: apiKey
    secret: true          # value is never written here
    description: Ask the team lead
  - key: debug
    value: "false"
    enabled: false
```

```yaml
# .apitest/local.yaml   (local only, git-ignored, created automatically)
environments:
  0193f2c1-...:           # by environment id
    apiKey: sk_live_123
    baseUrl: http://localhost:3000   # local value overrides the shared value
collection:
  token: eyJhbGci...
activeEnvironment: 0193f2c1-...
```

Collection variables use the same list form in `collection.yaml` under `variables:`. The loader still accepts the old `key: value` map, read as shared values.

### Behaviour
- When a script or `extract` sets an environment or collection variable, **the app** writes it to the local value, which persists. **The CLI** keeps it in memory only, unless `--persist-vars` is passed.
- There is a "Copy local value to shared value" action for each variable. It is never available for secrets.
- **Editor UI:** a table with columns Enabled, Key, Shared value, Local value, Secret, Description. A "Reset local values" button clears them.
- **Request editor:**
  - `{{var}}` placeholders are highlighted green when they resolve and red when they don't.
  - Hovering shows the value and which scope it came from.
  - Typing `{{` opens autocomplete.
- Secrets are masked everywhere: the UI (with an eye toggle), history, reports, saved examples, code snippets and console logs.

---

## 4. Saved responses

### 4a. Examples (shared, committed)
"Save as example" in the response viewer stores the request as sent and the response, under a name.

```
users/
  01-create-user.yaml
  01-create-user.examples/
    201-created.yaml
    400-missing-email.yaml
    large-export.body.json      # body stored next to the example when > 256 KB or binary
```

```yaml
# 01-create-user.examples/201-created.yaml
id: 0193f2c9-...
name: 201 Created
savedAt: 2026-11-17T10:00:00Z
request:                 # resolved request with secrets masked
  method: POST
  url: https://staging.example.com/users
  headers: { Content-Type: application/json }
  body: '{"name":"Ram","email":"ram@example.com"}'
response:
  status: 201
  headers: { content-type: application/json }
  timeMs: 84
  body: |
    { "id": 7, "name": "Ram" }
  # or: bodyFile: large-export.body.json
```

- Examples show in the sidebar under their request. They open read-only with a "Compare with last response" action.
- They are kept and passed through by the Postman and OpenAPI importers (§7).
- Later, the mock server and API docs will use them.

### 4b. Save body to file
"Save response body…" opens a native save dialog. The default file name comes from `Content-Disposition`, or from the request name plus an extension based on the content type. Binary bodies (PDF, images, zip) are saved byte for byte. The CLI equivalent is `--save-responses <dir>`, which writes one file per request.

### 4c. Last response and history (local only)
- The last response for each request is kept in `.apitest/cache/` and shown again when the request is reopened.
- History lives in the app's user-data folder: the last 500 sends, searchable, with one-click re-send.
- History can compare any two responses (side-by-side JSON diff).
- Response bodies over 5 MB are truncated in history.

---

## 5. Remaining MVP features

### Auth (collection, folder and request level; `inherit` walks up the tree)
- **OAuth2 client credentials:** token URL, client ID and secret, scope. The token is cached locally and refreshed automatically before it expires.
- **OAuth2 authorization code + PKCE:** opens an Electron window to sign in and catches the redirect. Tokens are stored as local values only. The CLI supports client credentials only.

### Scripts (v1.2)
- **Where scripts go:** `scripts: { pre: "...", post: "..." }` in request, folder and collection files. Inline code or `file: ./scripts/x.js`.
- **Run order:** collection pre, folder pre, request pre, then send, then request post, folder post, collection post.
- **Sandbox:** QuickJS through `quickjs-emscripten`, not `node:vm`, which is not a security boundary.
  - Limits: no file system or network access, a 5-second time limit, a 64 MB memory limit.
  - The same sandbox runs in the app's main process and in the CLI.
- **API, kept small and documented in `docs/scripting.md`:**
  - Variables: `at.variables.get/set`, `at.environment.get/set`, `at.collection.get/set`.
  - Request (pre scripts can change it): `at.request` (method, url, headers, body).
  - Response: `at.response` (status, headers, `json()`, `text()`, `timeMs`).
  - Tests: `at.test(name, fn)` and `at.expect(x)`, with `toBe`, `toEqual`, `toContain`, `toMatch`, `toBeGreaterThan`, `toBeLessThan`, `toHaveProperty`, `toBeType`.
  - Logging: `console.log`, shown in a console panel.
  - Helpers: `at.uuid()`, `at.base64`, `at.crypto.hmacSha256/sha256` (for signing APIs).
- Script test results appear next to the declarative assertions and count toward pass/fail.

### Runner (v1.2)
- **Data-driven runs:** `--data users.csv` or a JSON array. Each row becomes the "data row" variable scope (§3), and the collection runs once per row.
- **Options:** `--iterations N`, `--delay ms`, and a `retries:` setting (request or run level) for network errors and listed status codes, with backoff.
- **Run panel:** live progress, filter to failures, re-run only the failed requests, export reports.
- **Reports:** JUnit, JSON, plus a self-contained **HTML report** with collapsible requests, assertions, and masked request and response details.

### Network (v1.1)
- **Cookies:** storage for each environment, kept local. A cookie viewer and editor. Cookies are sent automatically for matching domains, and this can be turned off per request.
- **Proxy:** system proxy, or a custom HTTP/HTTPS proxy with a bypass list (undici `ProxyAgent`).
- **TLS:** a global "Verify TLS certificates" toggle with a per-request override, custom CA certificates, and client certificates per host (PFX or PEM).

### Developer conveniences
- **Code snippets:** cURL, JavaScript fetch, Python requests, C# HttpClient, Go net/http. Generated from the resolved request with secrets masked by default.
- **Keyboard shortcuts:** Ctrl+Enter sends, Ctrl+S saves, Ctrl+N new request, Ctrl+K quick-open search.
- **Tabs:** multiple open requests, with a dirty indicator for unsaved changes.
- **Theme:** dark and light.

---

## 6. Core API changes (do these first, in `packages/core`)

```ts
interface WorkspaceStore {
  open(root: string): Promise<Collection>;
  saveRequest(item: RequestItem): Promise<void>;
  moveItem(id: string, newParentPath: string): Promise<void>;
  deleteItem(id: string): Promise<void>;
  saveFolder(folder: FolderItem): Promise<void>;
  saveEnvironment(env: Environment): Promise<void>;
  saveCollectionMeta(meta: CollectionMeta): Promise<void>;
  saveExample(requestId: string, ex: SavedExample): Promise<void>;
  deleteExample(requestId: string, exampleId: string): Promise<void>;
  getLocalState(): Promise<LocalState>;            // .apitest/local.yaml
  setLocalState(patch: Partial<LocalState>): Promise<void>;
  on(event: StoreEvent['type'], cb: (e: StoreEvent) => void): () => void;
}
```

- Add `id` to `Collection`, `FolderItem`, `RequestDef`, `Environment`. The loader fills in missing IDs and writes them back on the next save.
- Change `Environment.variables` to `Variable[]`, where `Variable` is `{ key, value?, secret?, enabled?, description? }`. Keep reading the old map form.
- `VariableScope` gains the data-row layer and local-over-shared resolution, and reports which scope each value came from (needed for hover).
- `runRequest` gains a script hook (`ScriptRunner` interface), a cookie jar, retries, proxy and TLS options.
- New modules:
  - `scripts/` (QuickJS sandbox and `at` API)
  - `cookies.ts` (tough-cookie)
  - `oauth2.ts`
  - `snippets/`
  - `reporters/html.ts`
  - `data.ts` (CSV/JSON readers)
  - `store/file-store.ts`
  - `local-state.ts`
- **Hard requirement:** every existing test keeps passing, and the old YAML files still load.

---

## 7. Importer contract (for the Postman/Swagger work in the other folder)

The import code being built separately must:
- Output the core types (`Collection`, `RequestDef`, `Environment`, `SavedExample`) and write through `WorkspaceStore` (or `saveRequest`/`saveEnvironment` until the store exists). It must not write its own YAML.
- **Postman v2.1** mapping:
  - Collection variables go to `collection.yaml` variables.
  - Environments (a separate export file) go to `environments/*.yaml`. Values of Postman `secret` variables go to the local state only.
  - Saved responses become examples.
  - Folders become folders. `auth` maps to the matching auth type, with an `inherit` fallback.
  - `event` scripts go into `scripts.pre`/`scripts.post` unchanged, marked `# imported from Postman: review`. `pm.*` calls are **not** converted automatically in the MVP. A small `pm` compatibility layer is a candidate for after the MVP.
- **Swagger 2 / OpenAPI 3** mapping:
  - One folder per tag and one request per operation.
  - `servers[0]` becomes `{{baseUrl}}`.
  - Path parameters become `{{param}}`.
  - Example request bodies are generated from schema examples or defaults.
  - Response examples become saved examples.
  - Security schemes map to auth.
- Give every imported item a fresh `id`. Keep the source ID in `meta.importedFrom` so re-importing can update items instead of duplicating them.
- Report anything it can't convert in an import summary instead of failing.

When that work is merged, its code goes in `packages/core/src/importers/`, and its tests in `packages/core/test/importers/` with fixture files.

---

## 8. Team collaboration

**Option A: git-based (works today, nothing to deploy).** The team keeps the collection folder in a shared repo. Shared values, examples and scripts are committed. Local values and secrets stay on each machine. The MVP adds git support in the app in M9 (status, conflict detection, a check that nothing local is committed); it does not run git commands for you.

**M9 (done Nov 2026).** The app reads git, it never writes it: no commit, pull, push or merge from the app (people keep using their git tool). Only read-only commands run (`git rev-parse`, `git status --porcelain`, `git ls-files`, `git check-ignore`), through the `git` on the PATH; without git, or outside a repository, the git parts simply don't show.
- **Status:** core `git.ts` `gitStatus(root)`: branch, ahead/behind its upstream, and the collection's changed, new, deleted, renamed and conflicted files (paths relative to the collection; `.apitest/` left out). The app shows the branch and a "N changed" badge in the sidebar header, a letter on changed requests in the tree (M, + for new, ! for a conflict), and a **Git** dialog listing every changed file, including deleted ones. It refreshes after file changes on disk (debounced), when the window gets the focus, and when `.git/HEAD` or the index change (a commit, checkout or pull made outside the app).
- **Refresh after pull:** the file watcher already reloads changed files; a `git pull` that changes many files at once must arrive as one reload, with open tabs following (existing `syncTabs`), without a restart. Tested with two real clones.
- **Merge conflicts:** a YAML file with git conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) is reported as a load error with a clear message per file ("Merge conflict: …"), never silently skipped or half-read. The app shows a banner naming the files; the Git dialog marks them as conflicted.
- **Commit check:** core `checkShared(root)`, also the CLI command **`apitest check [dir]`** (exit 1 when something is wrong, so it can run as a pre-commit hook or in CI): (1) `.apitest/` is ignored by git and none of it is tracked or staged; (2) no secret value appears in any file git would commit: secret local values from `.apitest/local.yaml` (environments, collection, folders), OAuth tokens from `.apitest/tokens.json`, and secret values still written in shared files by the old format (with the fix: open and save it in the app, which moves the value to local state). Each problem names the file and the variable, never the value. The Git dialog runs the same check ("Check before commit").
- **Team setup guide:** `docs/GIT.md`: repository layout, what is committed and what stays local, the pre-commit hook, resolving a conflict in a collection file, and running the collection in CI.

Option B below is planned as M10–M12 (§9), inside the MVP.

**Option B: self-hosted sync server (in the MVP, M10–M12).** Shared workspaces inside the app. Self-hosted only: each company runs its own server; there is no central hosted service.
- **Stack:** `apps/server`, a Node service (Fastify) with Postgres and WebSocket, shipped as a Docker image.
- **Data:** workspaces, members, and roles (owner, editor, viewer).
- **Sync:** collections are stored as documents keyed by ID. **Decided (Nov 2026): a synced local folder instead of a `RemoteStore`.** A shared collection is always also a normal folder on disk, kept by `FileStore`, so the runner, CLI, git, cookies, tokens and saved examples work unchanged, and people can keep working offline. An auto-sync engine in the main process sends each changed item and applies teammates' changes to the files. Those changes reach the UI as the same file-change events it already handles. Conflicts are resolved last-writer-wins per item, plus an edit lock while someone is editing a request.
- **Secrets:** never stored on the server. Optionally shared through a team vault later.
- **Sign-in:** email/password plus optional OIDC (Google, Microsoft, any OpenID Connect provider) for teams. The server side is done (M10). The desktop app signs in in M11a:
  - **"Sign in with Google" (or another provider):** nothing listens on the user's machine. The app calls `POST /api/auth/oidc/<provider>/app-start` and gets the provider's URL plus a poll token that only the app holds. It opens the URL in the system browser. After Google, the server stores the result in its database (`oidc_polls`) and shows a "You are signed in" page. The app polls `POST /api/auth/oidc/poll` until it gets its session token. **Done** (M11a step 2).
  - **Where the token lives:** in the main process, stored in the user-data folder. It never reaches the renderer, a collection or the bundle.
  - **Who may join:** with `APITEST_SIGNUP=invite`, a Google user needs a pending invitation for their Google email. A Google-verified email joins an existing account with that email.
  - **Limiting sign-in to the company:** a Google Workspace company sets the OAuth consent screen to **Internal**. The server has no domain filter of its own.
- **Team flow:** an owner creates a workspace, uploads a collection and invites teammates by email (editor or viewer). Each teammate signs in with their own Google account, opens the workspace in the app and works on the same collection. The server enforces their role.
- **Also enables:** shared run history, scheduled runs (monitors), comments, and a read-only web view of the docs.

**Sharing like Postman (M11c; decided Nov 2026).** People should share the way they do in Postman: sign in, click Share, type a colleague's email. The decision stays **self-hosted** (no central apitest service). The company's server is what makes it feel built in:
- **Built-in server:** the installer is built with the company's server address (`MAIN_VITE_APITEST_SERVER` at build time; `APITEST_SERVER` overrides it at run time). The Account dialog just says "Sign in"; the address can still be changed there for other servers.
- **My Workspace:** every account gets a personal workspace (`workspaces.personal_of`), made on first use. Only its owner is in it: no invitations, no role changes, it can't be deleted. It keeps your collections on the server and on your other computers.
- **Share button:** on the collection (sidebar header and the collection menu). Not shared yet: pick a team workspace or make a new one (default name "<collection> team"), and the collection is uploaded and linked (auto-sync from then on). Shared: the dialog shows the workspace, its members and an invite box. A collection in My Workspace is **moved** to a team workspace (uploaded there, removed from My Workspace, the folder relinked; same ids). Sharing is per workspace: everyone in it sees all its collections, and the dialog says so.
- **Invitations by email:** with `APITEST_SMTP_URL` (+ `APITEST_MAIL_FROM`) the server emails the invitation; without it the owner copies the link as before. A failed email never fails the invitation; the owner gets the link and the reason.
- **Proven emails join without a link:** an account's email counts as proven (`users.email_verified`) when the sign-in provider says it is verified, or when the person used an invitation sent to that address. Inviting a proven account adds it at once (and emails a notice); a proven account's pending email invitations are accepted when it signs in. A password account nobody checked still needs the link, so nobody can take someone's invitation by signing up with their address.
- **Shared in the sidebar:** a "Shared" section (and a list on the welcome screen) shows your workspaces and their collections. Clicking one opens it: the first time it is downloaded into `Documents/apitest/<workspace>/` (no folder dialog), later the same folder is opened. "Join with an invitation" lives there too.

**Presence, team runs, stop sharing (M12; done Nov 2026).**
- **Presence:** the app tells the server which request it shows (WebSocket `{type: "view", workspaceId, collectionId, itemId}`, `itemId` null for "the collection is open, no request"). The server keeps one view per connection, in memory like the edit locks, and sends `presence.changed` with everyone viewing that collection; subscribing sends the current `presence`. A view goes when the connection closes, unsubscribes, or its user leaves the workspace. In the app: initials next to a request in the sidebar ("Ada is viewing"), "Also here: Ada" in the request editor, and the people who have the collection open next to the Share button. Your own other windows are not shown.
- **Team runs (shared run history):** after a runner run of a shared collection, the app sends a **run summary** to the workspace (on by default; "Share results with <workspace>" in the runner). A summary is what the runner shows, without anything sensitive: per request its name, method, masked URL, status, time, passed or not, the error and the failed assertions' messages, iteration and attempts. **No bodies and no headers**, and it is built from the already-masked results, so secrets never leave. The server stores it (`runs` table, migration 4; any member may add one, viewers too, since running changes nothing), keeps the last 200 per collection, and announces `run.added`. The runner gets a **Team runs** list: who ran it, when, environment, passed/failed counts and time, with the failures of each run. CLI runs are not shared yet (they would need a token).
- **Stop sharing:** the Share dialog gets **Stop sharing…**: it unlinks this folder (`.apitest/sync.json` goes; the files stay, so it is a normal local or git collection again with the same ids), and can also delete the collection from the workspace (editors and owners). Moving a git-based collection in is Share (M11c); together they are "into a workspace and back out", with the same ids throughout.

**Deployment:** a Docker Compose setup with server, Postgres and Caddy (TLS). It can run on a single small VM or a company server. The desktop app connects by server URL plus sign-in. Google sign-in needs a Google Cloud OAuth client (web application) whose redirect URI is `https://<domain>/api/auth/oidc/google/callback`, with its id and secret set as `APITEST_GOOGLE_CLIENT_ID`/`_SECRET` (see `deploy/README.md`).

---

## 9. Milestones (build in this order; each must leave tests passing)

| # | Milestone | Done when |
|---|---|---|
| M1 | Core model upgrade (§6): IDs, the new variable model, local state, `FileStore`, change events | Old collections load; local values never appear in shared files (there is a test for this) |
| M2 | Electron shell (electron-vite + React), IPC, sidebar, tabs, request editor, response viewer, send | You can open `examples/demo-collection`, edit and save a request, send it and view the response |
| M3 | Variable editors (environment and collection), autocomplete and highlighting, globals, secrets masking | Switching environments changes resolved values; secrets are masked everywhere |
| M4 | Saved examples, save body to file, last response cache, history and compare | Examples round-trip; a PDF body saves byte-identical |
| M5 | Auth (OAuth2), cookies, proxy and TLS settings, code snippets | The OAuth2 client credentials token auto-refreshes in the demo server tests |
| M6 | Scripts sandbox and `at` API, console panel | Pre-script signing and post-script tests work in both the app and the CLI; an infinite loop is stopped at 5 s |
| M7 | Runner panel, data-driven runs, retries, HTML report, CLI flags | `apitest run --data users.csv -r html` produces a correct report |
| M8 | Merge the importers (§7), Windows installer (electron-builder NSIS), first-run onboarding | Postman sample collection and petstore OpenAPI import cleanly; installer works on Windows 10/11 |
| M9 ✅ | Team collaboration through git (§8, option A): git status in the app (changed, new and deleted files per collection), refresh after pull, merge-conflict detection with a clear message per file, a "commit check" that local values and secrets are not in any shared file, and a team setup guide | Two clones of one repo: edits made in one show up in the other after `git pull`, without restarting; a YAML file with conflict markers is reported (not silently skipped). **Done** (Nov 2026) |

### Shared workspaces (§8, option B; part of the MVP, the release follows M12)

| # | Milestone | Done when |
|---|---|---|
| M10 ✅ | Sync server (`apps/server`): Fastify + Postgres + WebSocket, Docker Compose with Caddy; workspaces, members, sign-in (email/password, OIDC incl. Google and Microsoft); invitations; roles (owner, editor, viewer) enforced on the server; collections stored as items keyed by id, with an explicit parent id and sort order | A workspace can be created, a member invited, and a collection uploaded and downloaded intact (same ids) through the API. **Done** (Nov 2026) |
| M11a ✅ | Connect the app to a server: Settings → Account (server URL; sign in with email/password or any provider the server lists, e.g. "Sign in with Google", via system browser + loopback callback + `oidc/exchange`; sign out); token kept in the main process only; a Workspaces panel (list workspaces and their collections, create a workspace, open a collection into a local folder, upload the open collection); owners invite members by email with a role and copy the invitation link; a "changed by someone else" notice from the WebSocket `collection.changed` event; viewers see the collection read-only | Smoke test against an in-process server with the fake OIDC provider: sign in with "Google", create a workspace, upload the demo collection, a second app instance signed in as an invited editor opens it and sees the first one's upload; a viewer's save is refused |
| M11b ✅ | Auto-sync of linked folders (instead of a `RemoteStore`, see §8): item-level saves instead of whole-collection uploads ; live updates applied to the files and reported as file changes; last-writer-wins per item, plus an edit lock while someone edits a request; secrets and local values stay on each machine | Two app instances on one workspace see each other's saves within a second; an edit to a request locked by someone else is refused with their name |
| M11c ✅ | Sharing like Postman (§8): company server built into the installer; "My Workspace" for every account; Share button and dialog (share to a new or existing team workspace, move out of My Workspace, invite by email with a role); invitation emails over SMTP; proven emails are added without a link; "Shared" list in the sidebar and on the welcome screen that opens a shared collection with one click | Server tests: personal workspace made once and closed to others; an invitation is emailed (test mailer); a verified Google user is added at once and a pending invitation is accepted on sign-in, an unverified password account is not. Sync smoke: share the demo collection from the Share dialog into a new workspace; the invited second app instance sees it under Shared and opens it with one click |
| M12 ✅ | Presence (who is viewing a request); shared run history; moving a git-based collection into a workspace and back (§8, "Presence, team runs, stop sharing"). (Server-side roles moved to M10, done.) | A collection moved into a workspace and back out keeps its ids and passes its runs (test against the demo server). Server tests: presence is shown and cleared on close; a run is stored without bodies or headers, listed newest first, trimmed to 200, announced live. Sync smoke: a second app sees who views which request; a run in one app appears under Team runs in the other; Stop sharing unlinks the folder and it still runs. **Done** (Nov 2026) |

For the demo server (`examples/demo-server.mjs`), add an OAuth2 token endpoint, a cookie login, a binary download (PDF) and an HMAC-signed endpoint, so that M4–M6 have real end-to-end tests.
