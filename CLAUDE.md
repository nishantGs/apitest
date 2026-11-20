# apitest – notes for Claude Code

A lightweight Postman-style API testing tool. Plain YAML collections kept in git, one engine shared by a CLI and an Electron desktop app. The primary dev machine is **Windows**, so everything must work in PowerShell.

## Commands
- `npm install`: install all workspaces
- `npm run build`: `tsc -b` for core, cli and the sync server. Run it after changing core, because the CLI and server import the built `dist/`
- `npm run server:start`: the sync server (`APITEST_PGLITE_DIR=./data` for an on-disk embedded database; see `deploy/README.md`)
- `npm test`: vitest, unit and end-to-end tests (e2e starts `examples/demo-server.mjs` on a random port)
- `npm run demo:server`, then `npm run demo:run` (or `npm run demo:run:data`: 3 data rows, writes `reports/report.html`): manual end-to-end check on port 4010
- `node packages/cli/dist/index.js --help`
- `npm run desktop:dev`: Electron app with hot reload
- `npm run desktop:test`: build the app and run `apps/desktop/test/smoke.mjs` (Playwright drives the real Electron app against a temp copy of the demo collection), then `sync-smoke.mjs`. Run it after UI or IPC changes
- `npm run test:sync -w @apitest/desktop`: only the sync smoke test (the app against an in-process sync server and the fake OIDC provider; needs `npm run build` first, it imports `apps/server/dist`)
- `npm run typecheck -w @apitest/desktop`: typecheck main, preload and renderer
- `npm run desktop:dist`: Windows NSIS installer `apps/desktop/release/apitest-setup-<version>.exe`; then `npm run test:installed -w @apitest/desktop` installs it silently, runs the smoke test against the installed app and uninstalls

## Layout
- `packages/core/src/`
  - `types.ts`: all shared types (RequestDef, Variable, Environment, LocalState, SavedExample, RunSummary, ...). The renderer imports only this file
  - `ids.ts`: `uuidv7()` for new items, `legacyId()` for items in old files (derived from kind + path, stable until saved)
  - `local-state.ts`: `.apitest/local.yaml` (local values, secrets, active environment); writes its own `.gitignore`
  - `store/`: `WorkspaceStore` interface and `FileStore` (all writes, typed change events via chokidar, `trash` option for the Recycle Bin)
  - `collection.ts`: load (with format-0 migration and id repair), `serializeRequest/Folder/Environment/CollectionMeta`, `saveEnvironment` (moves secret values to local state), `flattenRequests`, `inheritedAuthFor`, `foldersOf` (folders around a path, outermost first), `allFolders`
  - `variables.ts`: `VariableScope` (named layers, `source()` for hover), `{{var}}` resolution, the variable model (`parseVariables`, `serializeVariables`, `effectiveValues`, `secretValuesFor`)
  - `executor.ts`: `prepareRequest` (resolve vars, auth incl. OAuth 2.0, body; records `resolved.body` for snippets) and `sendRequest` (via `network.ts`)
  - `network.ts`: `sendRaw` (undici `request`, redirects followed by hand, cookie jar), `NetworkOptions` (proxy + bypass or `resolveProxy`, `verifyTls`, extra CAs, client certificates per host), dispatchers cached by settings
  - `cookies.ts`: tough-cookie jar helpers (`listCookies`, `putCookie`, `jarToJSON`, ...)
  - `oauth2.ts`: client credentials and authorization code + PKCE, `TokenStore` (memory in the CLI, `.apitest/tokens.json` in the app), refresh shortly before expiry
  - `scripts/`: `sandbox.ts` runs one script in QuickJS with the `at` API; `chain.ts` builds the pre/post chain for a request (collection, folders, request; inline or `file:`)
  - `snippets.ts`: code snippets (cURL, JS fetch, Python requests, C# HttpClient, Go) from a `ResolvedRequest`; `toCurl` uses it
  - `assertions.ts`: YAML shorthand parse/serialize, evaluation, `extractValue`
  - `jsonpath.ts`: small JSONPath subset, no dependency
  - `runner.ts`: `buildScope` (runtime > data > overrides > environment > folders (closest first) > collection > globals, local over shared; pass `path` for the folder layers), `folderLayers`, `runRequest` (pre scripts, send with retries, assertions, extracts, post scripts) and `runCollection` (one cookie jar per run unless given; iterations, `dataRows`, `only`)
  - `curl.ts`: cURL import and export
  - `reporters.ts`: JUnit XML and JSON reports (secrets masked); `html-report.ts`: `toHtmlReport`, one self-contained HTML file (inline CSS and a few lines of inline JS, nothing external), values masked *before* they are escaped
  - `data.ts`: data files for data-driven runs: `parseCsv` (RFC 4180, BOM, CRLF, multi-line quoted fields), `parseJsonData` (array of objects; non-strings become JSON text), `loadDataFile`
  - `bundle.ts`: the apitest bundle (`.apitest.json`), the export format: the collection's files as they are on disk (binary as base64), **never** `.apitest/`; `collection.yaml` and environments are re-serialized so secret values can't leave even from old files. `validateBundle` rejects unsafe paths (`..`, absolute, drive letters, `.apitest/`); `writeBundle` only writes into an empty folder. Export is desktop-only by decision (no CLI command).
  - `importers/`: `parseImport` detects and converts Postman v2.0/v2.1 collections and environments (`postman.ts`) and OpenAPI 3.x / Swagger 2.0 (`openapi.ts`); `writeImportedCollection` writes a new numbered collection folder and refuses non-empty folders. Fixtures for the demo API are in `examples/import/`; `test/import.test.ts` imports them and runs them against the demo server
  - `sync/items.ts`: a collection as flat sync items (`collectionToItems`, `itemsToBundle` which validates, `writeItemsToFolder`); `sync/client.ts`: `SyncClient` for the sync server's API
  - `sample.ts`: the first-run sample collection (`writeSampleCollection`)
- `apps/server/`: the self-hosted sync server (M10). `src/app.ts` (`buildApp`: all routes, roles, WebSocket), `db.ts` (`Db` over `pg` or PGlite, `migrate`), `migrations.ts`, `oidc.ts` + `jwt.ts` (OpenID Connect, ID token checks with node:crypto), `hub.ts` (WebSocket fan-out), `config.ts` (env vars), `crypto.ts` (scrypt, tokens). Tests in `apps/server/test/` use in-memory PGlite and `fake-oidc.ts`. `Dockerfile` (build context: repo root); `deploy/` has docker-compose.yml (server + Postgres + Caddy), Caddyfile, .env.example and the self-hosting guide
- `packages/cli/src/index.ts`: `run`, `init`, `import` and `import-curl` via `node:util` parseArgs. Exit codes: 0 pass, 1 test failure, 2 usage error
- `apps/desktop/`: Electron app (electron-vite, React, CodeMirror 6)
  - `src/shared/ipc.ts`: channel names and the typed `DesktopApi`, the only contract between renderer and main
  - `src/main/ipc.ts`: IPC handlers on top of one `FileStore` per collection, session variables, runs. `store.ts`: settings and history in the user-data folder (not the collection store). `net-settings.ts`: Settings → Network to `NetworkOptions`, cookie jars (`.apitest/cookies.json`) and the OAuth token store (`.apitest/tokens.json`). `oauth-window.ts`: the authorization code sign-in window
  - `src/preload/index.ts`: exposes `window.api` and nothing else
  - `src/renderer/src/`: `App.tsx` holds state; `components/` holds the screens
- `examples/`: demo API server and an example collection; the e2e tests depend on both

## Decisions (don't undo without asking)
- HTTP goes through undici `request`, **not `fetch`**. `fetch` blocks some ports (for example 6000) and some headers. Since M5, redirects are followed by hand in `network.ts` (`sendRaw`), not by undici's redirect interceptor: cookies set on a redirect response must be stored before the next hop, and `Authorization`/`Cookie` are dropped when a redirect leaves the origin. 301/302 after POST and 303 become GET; at most 10 hops.
- Core is Node-only. In Electron it must run in the **main process** and the UI calls it over IPC. Never send requests from the renderer, where CORS would block them.
- The YAML format is the public contract. Keep `serializeRequest` output readable and round-trippable (there's a test for that).
- Assertions stay declarative. Scripts (M6) run in **QuickJS** (`quickjs-emscripten`, WebAssembly), never in Node's `vm`: no files, network, timers or Node APIs; 5 s and 64 MB limits. Data crosses the boundary as JSON only; host helpers (uuid, base64, sha256, HMAC) are explicit `__host_*` functions.
- ESM everywhere (`"type": "module"`, NodeNext). Relative imports in TS use `.js` extensions.
- Paths inside a collection are always stored with `/`. Convert with `path.sep` when reading from disk.

## M1 decisions (core model, see MVP.md)
- `formatVersion: 1` in collection.yaml. Format 0 (no ids, variable maps, `secrets:` lists) loads unchanged and is upgraded only when saved. A newer version than we know is refused with a clear error.
- Ids: new items get UUID v7. Items in old files get a **derived** id (`legacyId(kind, path)`), so local state keyed by it survives until the file is saved. Before an old file is moved or renamed, its id is written into it (`FileStore.persistId`), otherwise the move would change it. Duplicate ids (copied files) are repaired on load.
- **No secrets in shared files.** `serializeVariables` never writes a secret's value; `saveEnvironment`/`saveCollectionMeta` move such values into local state first. `test/store.test.ts` has the "local values never appear in shared files" test; keep it.
- Folder auth is real now (`folder.yaml` `auth`, `inheritedAuthFor`). Importers keep auth on folders instead of copying it.
- Duplicating a request or creating one from history/cURL always gets a new id.

## Phase 1: Electron desktop app (MVP built)
All seven MVP screens below exist and are covered by the smoke test. Desktop decisions:
- The main process bundles `@apitest/core` from its **TypeScript source** (Vite alias), so the app never needs `packages/core/dist`. The renderer aliases `@apitest/core` to `types.ts` only, so it can import types and constants but never Node code.
- The preload builds as **CJS** (`index.cjs`) so `sandbox: true` stays on. Main is ESM.
- The main process accepts only collection roots the user opened, and checks every relative path stays inside the root (`FileStore.inside()`).
- Single sends keep extracted variables per collection for the session. The runner always reads the saved files, like the CLI.
- Delete and env delete use `shell.trashItem` (Recycle Bin), never `rm`.
- The renderer creates the run ID, so early `run:event` messages are never dropped.
- `electron` is pinned to an exact version because electron-builder needs it.
- `APITEST_USER_DATA` overrides the user-data folder (used by tests).
- The main process uses one `FileStore` per collection (`storeFor`); only the collection in the window is watched. The selected environment is `activeEnvironment` in local state, by id.
- **M2:** the app writes collection files only through `FileStore` (create, duplicate, rename, move, delete included; these four extra methods are in `WorkspaceStore` too). Tabs (`lib/tabs.ts`) are keyed by request id, so they follow renames and moves; `syncTabs` reconciles them after every reload and never overwrites unsaved edits (a deleted file with edits becomes an unsaved tab). Open tabs are remembered per collection in localStorage. Theme: `lib/theme.tsx`, `data-theme` on <html>, light values in `styles.css`.
- **M3:** `{{var}}` support is a CodeMirror extension (`lib/var-extension.ts`: highlight, hover, autocomplete) used by `VarInput` (one-line field replacing `<input>` in the request editor) and by the body editors. The lookup (`lib/vars.ts` `buildVarLookup`) mirrors core's `buildScope` for display; keep the two in sync. The completion source must be one stable function per editor (CodeMirror matches results to sources by identity). `.var-input` has `contain: inline-size` (its width comes from the layout, never from the text: CodeMirror reports a whole long line as its minimum width), key/value and assertion tables use `table-layout: fixed` with a `<colgroup>` (key 35%), and `.request-pane` is `grid-template-columns: minmax(0, 1fr)`; without these a long URL or value widened the whole request pane and response. Editable CodeMirror fields swallow Mod-Enter so Ctrl+Enter only sends. Globals live in the app settings (`settings.json`), never in a collection. **Every result the main process returns to the UI is masked** (`maskDeep` with collection, environment and global secrets), so the Request tab, the runner and Copy as cURL never show secret values.
- **M4:** core keeps the exact response bytes as `HttpResponse.raw`, a **non-enumerable** property, so JSON reports, history and IPC can never serialize it; read it in-process only. `binary: true` bodies have `body: ''`. Examples live in `<request>.examples/` (`FileStore.saveExample/getExample/readExampleBody`); binary bodies and text over 256 KB go in a `.body.<ext>` file next to the example. The main process keeps recent responses' bytes in memory (`main/responses.ts`, by `responseId` = history id) and each request's last response in `.apitest/cache/responses/`. History: `history.json` is an index without bodies; bodies are `history/<id>.body` (5 MB cap, 500 entries). In the renderer, **change tabs only through `changeTabs`/`setActive`**: they update the refs synchronously, which stops a file-watcher reload from dropping a just-opened tab.

## M5 and M6 (auth, network, snippets, scripts)
- OAuth 2.0 tokens are masked like secrets through `RequestResult.extraSecrets` (**non-enumerable**, like `HttpResponse.raw`): read it in the main process/CLI before masking, it never reaches JSON or IPC. The UI only ever gets a token's status (`oauth:status`), never the token.
- Token, cookie and network state is local: tokens and cookie jars in `.apitest/` (one jar per environment id, `no-environment` without one), Settings → Network in `settings.json`. Nothing of it goes in shared files or the bundle.
- The app's runner uses the environment's persisted cookie jar (same as single sends); the CLI uses a fresh jar per run.
- `Settings → Network` proxy mode `system` asks Chromium (`session.resolveProxy`, so PAC works) through `NetworkOptions.resolveProxy`; the CLI reads `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`.
- Authorization code sign-in: a modal `BrowserWindow` with its own in-memory session; `webRequest.onBeforeRequest` cancels the navigation to the redirect URL and takes the code from it (so the redirect URL need not exist). One window per token key at a time. The CLI can't sign in; it fails the request with an explanation.
- Scripts set variables through `onVariableSet`: the app saves `at.environment.set`/`at.collection.set` as local values (session value when no environment is selected); the CLI keeps them for the run unless `--persist-vars`. A secret variable's new value joins the masked values.
- Snippets are generated in the main process from `prepareRequest` (scripts not run; OAuth becomes the cached token or a placeholder, never a fetch) and masked unless the user ticks "Show secrets". `SNIPPET_LANGUAGES` and `CookieInfo` live in `types.ts` so the renderer can use them.
- Folder and collection description/variables/auth/scripts are edited on their pages (see below; `folder:settings-save`, `collection:settings-save`). Saving collection variables from the Variables window keeps the collection's scripts.
- `quickjs-emscripten` and `tough-cookie` are dependencies of the desktop app too, so electron-vite keeps them external (QuickJS loads its `.wasm` from node_modules).

## Folder variables and folder pages
- `folder.yaml` has `variables` (same model as collection variables) and `description`; `collection.yaml` has `description`. Local values of folder variables are in local state under `folders: { <folder id>: {...} }`; `FileStore.saveFolder` moves secret values there, and deleting a folder drops its local values.
- Priority: environment > folders (closest first) > collection > globals. An environment value beats a folder value so switching environments always takes effect. Each request gets its own scope in a run: `VariableScope.withLayers` shares the run's layer objects (so extracts and script values carry over) and inserts that request's folder layers before `collection`. The renderer's `buildVarLookup` mirrors this with `path` (the active request or folder page).
- `secretValuesFor` walks every folder, so folder secrets are masked in runs, history, reports and examples.
- Scripts: `at.globals.get/has/set` (layer `global`, `onVariableSet` target `globals`). The app saves globals set by scripts into `settings.json`; the CLI keeps them for the run. There is no `at.folder`: a request can be in several folders.
- The bundle export re-serializes `folder.yaml` (like `collection.yaml`) so a secret value typed in by hand can't leave, keeps the collection's scripts and description, and includes `file:` script files.
- Desktop: open tabs are `AnyTab = Tab | PageTab` (`lib/tabs.ts`). A `PageTab` (key `page:<folder id>` or `page:collection`) edits a `PageDraft` (description, variable rows, auth, scripts); `syncTabs` follows folders by id, refreshes untouched pages and closes pages of deleted folders. Use `updateTab` for request tabs and `updatePage` for pages; `isPage()` narrows. Clicking a folder row opens its page (and expands it); the chevron only folds. The collection name in the sidebar opens the collection page. The variables table is `components/VariableTable.tsx` with its row helpers in `lib/var-rows.ts`, shared with the Variables window.

## M7 (runner: data, iterations, retries, HTML report)
- `retries:` in a request file is `RetryPolicy` (`retries: 2` is short for `{ count: 2 }`; also `delayMs`, `statuses`). Network errors are always retried; statuses only when listed. The wait is `delayMs` (default 500) doubling per retry, capped at 30 s. Only the **send** is retried: pre scripts are not run again. A stopped run ends the wait and reports the last attempt. Each retry adds a console line (source `retry`), and `RequestResult.attempts` is set when it was sent more than once. The request's setting beats the run's (`--retries`, the runner's Retries field). Single sends in the app use the request's own setting.
- `runCollection`: `iterations` defaults to the number of `dataRows`, else 1; rows repeat when there are more iterations. One `data` layer object for the whole run, refilled per iteration (so `withLayers` scopes see it); the runtime layer (extracts, script values) carries over between iterations, like Postman. `iteration` is set on results, `RunSummary.iterations` and `onRequestStart`'s `iteration` only when there is more than one; `index`/`total` count across iterations. `only` (paths) is "re-run failed"; it reruns those requests for every iteration.
- JUnit names repeated requests `Name [iteration N]`.
- Desktop: data files are chosen through `data:pick` (an open dialog); the main process remembers chosen paths and `run:start` refuses any other `dataFile`. The file is read again at each run. The data preview is masked like everything else.
- The demo collection's "Create user" uses `{{fullName}}` (collection variable `Ram`), so `examples/data/users.csv` drives it. The demo server's `/flaky?key=&fail=&status=` fails `fail` times per key, then answers 200 (retry tests).

## M8 (importers, installer, first run)
- Imported requests and folders carry `importedFrom` (YAML field; `postman:<item id>` or `postman:path:<names>` when the export has no ids, `openapi:<operationId>` or `openapi:<METHOD> <path>`, folders `openapi:tag:<name>`). `createRequest` and `duplicateRequest` drop it, so a copy is never matched. `updateImportedCollection` (CLI `import --update`, app Import → Update) matches by it: source fields replace, fields the source doesn't set are kept (your assertions, scripts, retries); your scripts beat a commented copy; new items are numbered after the existing ones; nothing is deleted (`notInSource`); collection variables are only added; environments with a taken name are skipped. It refuses a collection with no `importedFrom` at all.
- Postman scripts are **kept commented out** (`commentedScript`), never run: pre-request, folder and collection scripts always; a test script only when some line could not be converted (the converted lines are assertions already). `pm.*` is still not emulated.
- Saved responses (Postman `response[]`) and OpenAPI response `example`/`examples` (only explicit ones, never generated from a schema; numeric status codes only) become saved examples through `FileStore.saveExample`. `ImportedItem` requests have `examples`; `countItems` counts them.
- Postman OAuth 2.0 client credentials / authorization code (± PKCE) → `oauth2` auth (plain authorization code gets `pkce: false`); implicit and password stay bearer `{{accessToken}}`. OpenAPI `clientCredentials`/`authorizationCode` flows (Swagger 2 `application`/`accessCode`) → `oauth2` with `{{clientId}}`/`{{clientSecret}}`; relative token URLs get `{{baseUrl}}`.
- Fixtures: `packages/core/test/fixtures/import/` has the Petstore OpenAPI 3 spec (with response examples) and a Postman sample collection that runs against the demo server; `test/import-m8.test.ts` covers both and the update flow.
- First run: `writeSampleCollection` (core `sample.ts`; `apitest init --sample`; the welcome screen's "Try the sample collection", which asks for a parent folder and writes `apitest-sample[-N]`). It calls httpbin.org; `test/sample.test.ts` runs it against a local stand-in. Settings gain `recentCollections` (max 8, filtered to existing collections and allowed as roots on read) and `onboarding` (the Getting started checklist: `environment`, `sent`, `saved`, `ran`, `dismissed`, ticked by the renderer through `onboarding:update`).
- Installer: `electron-builder.yml` (NSIS, per-user by default with an "everyone" choice, shortcuts, `apitest-setup-<version>.exe`, English locale only). The icon is drawn by `apps/desktop/scripts/make-icon.mjs` (no dependencies) into `build/icon.ico` and `build/icon.png`; rerun it after changing the design. `npm run test:installed -w @apitest/desktop` installs the built setup silently into a temp folder, runs the whole smoke test against the installed exe (`APITEST_EXE`), and uninstalls. Not code-signed.

## M10 (sync server)
- `apps/server`: Fastify 5, `@fastify/websocket`, `pg`. Without `DATABASE_URL` it runs on **PGlite** (Postgres in WebAssembly; `APITEST_PGLITE_DIR` or memory), which is also what the tests use: no Docker or Postgres needed on the dev machine. Docker Compose is in `deploy/` (not verified on this machine: no Docker here).
- Collections are stored as **items** (`items` table: one row per collection/folder/request/environment/example/file, keyed by id, with `parent_id` and `sort`), converted by core `sync/items.ts`. It is built on the bundle export, so the same rules hold: nothing from `.apitest/`, and **secret variables never carry a value** (stripped both when making items and when writing them). `itemsToBundle` validates a whole set (ids, parents, kinds, cycles, unsafe names, duplicate paths, invalid requests) and the server runs it on every upload: a stored collection always writes back. Downloads write through `writeBundle` (empty folder only). Content with a NUL character travels as base64.
- Item `data` is a Postgres **`json`** column, not `jsonb`: jsonb reorders object keys, which reordered JSON request bodies. Changes are detected with a key-sorted comparison. The server test compares downloaded items by exact JSON text.
- Versions: `collections.version` goes up once per upload that changes something; changed items get that version; items left out become tombstones (`deleted_at`). `GET …/changes?since=N` returns both (groundwork for M11).
- Auth: email + password (scrypt), opaque bearer tokens stored as SHA-256, 30-day sessions. Signup is `invite` by default (the first account, people with an invitation, and OIDC users with a pending invitation) or `open`. Invitations are per email, 7 days, one use; `/invite/<token>` is a small HTML page. OIDC: generic discovery + PKCE + state/nonce stored in the DB; a sign-in may only return to loopback, the public URL or `APITEST_OIDC_RETURN_URLS`; the client gets a one-time code (`POST /api/auth/oidc/exchange`). A provider email joins an existing account only when `email_verified` is true.
- Roles are already checked on the server (viewer < editor < owner; non-members get 404). A workspace always keeps one owner. M12 adds presence and run history.
- WebSocket `/api/ws` (token in the `Authorization` header or `?token=`): `subscribe` to a workspace; events `collection.changed/deleted`, `members.changed`, `workspace.changed`, `workspace.removed`. One process only (no LISTEN/NOTIFY yet).

## M11 (app ↔ sync server; in progress: steps 1–7 of 10 done: M11a complete, M11b server side done; see the plan in MVP.md §9 M11a/M11b)
- Server item changes (step 6): `PATCH …/items {put, delete}` (+ single `PUT`/`DELETE …/items/:id`). Uploads and item changes share `storeCollection` (diff against the stored rows; unchanged items keep their version; one collection version per change; tombstones). An item change rebuilds the full set (current items + puts − deletes with their descendants) and runs `checkStorable` (`itemsToBundle`) on it, so a change can never leave a collection that doesn't write back. Last writer wins per item. `collection.changed` events carry `items` (`{id, kind, deleted?}`).
- Edit locks (step 7): `apps/server/src/locks.ts`, in memory like the hub. A lock belongs to a WebSocket connection (`lock`/`unlock` messages, 60 s, renewed by sending `lock` again, released on close, on removal from the workspace and on becoming a viewer). `storeCollection` refuses (423 `locked`) any write or delete of an item someone else holds, for item changes and whole uploads alike. Subscribing sends the current `locks`; changes go out as `lock.changed`.
- **App sign-in never listens on this machine.** `POST /api/auth/oidc/<id>/app-start` returns the provider URL and a poll token; the browser goes provider → `/callback`, which writes the result into `oidc_polls` (migration 2) and redirects to the server's `/signed-in` page; the app polls `POST /api/auth/oidc/poll` (pending → done once, with a session). The poll token is never in a browser URL. `SyncClient.signInWithProvider(provider, openUrl, { signal })` does the whole loop. The old `returnTo` + `exchange` flow is kept for other clients.
- Desktop: `main/account.ts` keeps `<userData>/account.json` (`server`, `user`, token encrypted with `safeStorage`, DPAPI on Windows). The token never reaches the renderer: IPC returns `AccountInfo` only. `accountClient()` gives the main process a signed-in `SyncClient`. Changing the server signs out. UI: `components/AccountDialog.tsx`, the Account button in the top bar and on the welcome screen.
- `.apitest/sync.json` (core `sync/link.ts`) records which server/workspace/collection/version a folder is linked to; local only.
- `invitationToken()` accepts a full invitation link or a bare token.
- Workspaces (step 3): `main/workspaces.ts` (all calls through `accountClient()`) and `components/WorkspacesDialog.tsx` (top-bar button; shows `☁ <workspace>` when the open collection is linked). Upload sends the **saved** files (`loadCollection`), the whole collection. When the server's version is newer than the folder's `.apitest/sync.json` version it is refused as data (`UploadResult` `remote_newer`, not an exception: IPC drops error fields); "Upload anyway" forces it. A folder linked to one workspace can't be uploaded to another. Open downloads into a new folder inside a picked parent (`writeItemsToFolder`, never an existing folder) and links it. Viewers get no Upload button and the main process refuses too.
- Live notice and Reload (step 4): `main/live.ts` (`LiveSync`) keeps one WebSocket (undici, token in the `Authorization` header) for the watched collection's workspace, only when that folder is linked and the account is on the same server. It reconnects with backoff (2 s → 30 s) and, after each `subscribed`, compares versions once (`syncStatus`) so an upload made while offline is still reported. It ignores your own uploads (`by.id`) and versions the link already has, and reports each version once (`sync:event` → `components/SyncBanner.tsx`). `live.follow(root)` runs on every `collection:load` (a no-op for the same root) and with `restart` after sign-in/out and after an upload that linked the folder. The renderer clears a "changed" notice once `sync.version` reaches the announced version.
- Reload is core `sync/pull.ts` `applyItemsToFolder`: it writes new/changed shared files, removes the collection's files that left (through `remove` = `shell.trashItem` in the app), drops emptied folders, and never touches `.apitest/` or files the collection doesn't know (a README). The sync link stores `files` (SHA-256 per path of the **normalized** shared files, `sharedFiles(root)`), recorded at upload, open and reload. Reload is refused as data (`PullResult` `local_changes` with the paths) when the folder changed since then; "Reload anyway" forces it. This is a deliberate exception to "writes only through FileStore": a reload is a bulk replace of files, and the watcher/`reload()` picks it up like a git pull.
- The fake OIDC provider is `apps/server/test/fake-oidc.mjs` (plain JS so the desktop sync smoke test can use it). The sync smoke test patches `shell.openExternal` in the main process to capture the browser URL.

Original plan:
Suggested stack: Electron + Vite + React + TypeScript (electron-vite), CodeMirror 6 for body and response editors, electron-builder for the Windows installer (NSIS).

MVP screens:
1. Collection sidebar: open a folder; tree of folders and requests; new, rename, duplicate, delete; reload when files change on disk (chokidar).
2. Request editor: method and URL bar, tabs for Params, Headers, Body (none/json/text/form/multipart), Auth, Assertions and Extract. Save with Ctrl+S using `saveRequest`.
3. Response viewer: status, time and size; formatted, raw and headers views; pass/fail list for assertions.
4. Environment picker and editor, with secret values masked.
5. Runner panel: run a collection or folder with live progress (`onResult`), stop button, export JUnit/JSON.
6. History of the last 100 sends, stored in the app's user-data folder.
7. Import from cURL (paste box); "Copy as cURL" on a response.

IPC surface (preload, contextIsolation on, nodeIntegration off): `collection:open`, `collection:load`, `request:save`, `request:delete`, `request:send`, `run:start`, `run:stop`, `run:event`, `env:save`, `curl:import`.

## Roadmap after Phase 1
- **Decided:** shared workspaces inside the app are part of the MVP (MVP.md M10–M12, after M8), on a **self-hosted** sync server only (Docker; no central hosted service). Build order: M5–M8, M9 (git), then M10–M12, then release. (Nov 2026: the user chose to do M10 before M9.)
- **v1.1:** ~~Postman v2.1 and OpenAPI import, code snippets, cookie storage, OAuth2, HTTP proxy, TLS options~~ (done; M5).
- **v1.2:** ~~sandboxed JS scripts~~ (done; M6), ~~data-driven runs, retries, HTML report~~ (done; M7).
- **v2:** GraphQL, WebSocket, gRPC, contract tests, mock server, OS keychain for secrets.

## Known gaps
- Runner results can't be saved as examples or bodies yet; send the request on its own.
- "Save body…" writes the bytes as received, unmasked (it is the server's response); examples and history are masked.
- The CLI doesn't read app globals (they live in the desktop app's settings).
- Session values (extracted in the app) are shown unmasked in the Variables window; they are never secrets by declaration.
- Electron 45's clipboard is async; "Copy as cURL" could not be verified against the real OS clipboard in the test environment (the smoke test records what is copied instead).
- Desktop: drag and drop moves items between folders but doesn't reorder within a folder (order comes from file names and `seq`).
- Desktop: secrets are masked by exact value, so a secret inside base64 (basic auth header) is not masked in history.
- Import: Postman scripts are matched line by line against known patterns, not run. OpenAPI `application/octet-stream` bodies, cookie API keys and external `$ref` files are not supported. Parsing an 11 MB YAML spec (GitHub) takes about 4 s, most of it in the `yaml` library.
- Import: Postman OAuth 2.0 implicit and password grants become a bearer `{{accessToken}}`; `pm.*` scripts are kept commented out, not run (no `pm` compatibility layer). Re-import never deletes items that left the source; it lists them.
- OAuth 2.0: no implicit or password grants, no device code; the CLI can't do authorization code.
- Client certificate passphrases are stored in `settings.json` in plain text (OS keychain is v2).
- Scripts are synchronous: no `fetch`, `setTimeout` or `await` inside a script; `at.sendRequest` is not there.
- Runner: "Re-run failed" reruns the failed requests for every iteration, not only the iterations where they failed. Runner options (iterations, retries, data file) are not remembered between app restarts.
- The cookie viewer shows cookie values unmasked (they are not secrets by declaration), and a `Cookie` header from the jar is not masked in history.
- Installer: not code-signed (SmartScreen warns on first run); no auto-update.
- Sync server: the Docker image and Compose setup could not be run on the dev machine (no Docker); CI builds the image and checks /api/health on Linux. One server process only (WebSocket events don't cross processes). No email sending (invitation links are shared by hand), no password reset, no admin UI; the login rate limit is in memory. Uploads replace a whole collection; item-level saves and edit locks come with M11b (M11a connects the app: sign-in incl. Google, workspaces panel, invites).
- Sync: a folder without requests (e.g. one holding only `file:` scripts) loads as a folder, so a download writes a `folder.yaml` into it.
