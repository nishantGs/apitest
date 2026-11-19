# apitest – notes for Claude Code

A lightweight Postman-style API testing tool. Plain YAML collections kept in git, one engine shared by a CLI and an Electron desktop app. The primary dev machine is **Windows**, so everything must work in PowerShell.

## Commands
- `npm install`: install all workspaces
- `npm run build`: `tsc -b` for core and cli. Run it after changing core, because the CLI imports the built `dist/`
- `npm test`: vitest, unit and end-to-end tests (e2e starts `examples/demo-server.mjs` on a random port)
- `npm run demo:server`, then `npm run demo:run` (or `npm run demo:run:data`: 3 data rows, writes `reports/report.html`): manual end-to-end check on port 4010
- `node packages/cli/dist/index.js --help`
- `npm run desktop:dev`: Electron app with hot reload
- `npm run desktop:test`: build the app and run `apps/desktop/test/smoke.mjs` (Playwright drives the real Electron app against a temp copy of the demo collection). Run it after UI or IPC changes
- `npm run typecheck -w @apitest/desktop`: typecheck main, preload and renderer
- `npm run desktop:dist`: Windows NSIS installer in `apps/desktop/release/`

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
- **M3:** `{{var}}` support is a CodeMirror extension (`lib/var-extension.ts`: highlight, hover, autocomplete) used by `VarInput` (one-line field replacing `<input>` in the request editor) and by the body editors. The lookup (`lib/vars.ts` `buildVarLookup`) mirrors core's `buildScope` for display; keep the two in sync. The completion source must be one stable function per editor (CodeMirror matches results to sources by identity). Editable CodeMirror fields swallow Mod-Enter so Ctrl+Enter only sends. Globals live in the app settings (`settings.json`), never in a collection. **Every result the main process returns to the UI is masked** (`maskDeep` with collection, environment and global secrets), so the Request tab, the runner and Copy as cURL never show secret values.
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
- **Decided:** shared workspaces inside the app are part of the MVP (MVP.md M10–M12, after M8), on a **self-hosted** sync server only (Docker; no central hosted service). Build order: M5–M8, M9 (git), then M10–M12, then release.
- **v1.1:** ~~Postman v2.1 and OpenAPI import, code snippets, cookie storage, OAuth2, HTTP proxy, TLS options~~ (done; M5).
- **v1.2:** ~~sandboxed JS scripts~~ (done; M6), ~~data-driven runs, retries, HTML report~~ (done; M7).
- **v2:** GraphQL, WebSocket, gRPC, contract tests, mock server, OS keychain for secrets.

## Known gaps
- The importers don't carry Postman saved responses or OpenAPI response examples over as examples yet (M8).
- Runner results can't be saved as examples or bodies yet; send the request on its own.
- "Save body…" writes the bytes as received, unmasked (it is the server's response); examples and history are masked.
- The CLI doesn't read app globals (they live in the desktop app's settings).
- Session values (extracted in the app) are shown unmasked in the Variables window; they are never secrets by declaration.
- Electron 45's clipboard is async; "Copy as cURL" could not be verified against the real OS clipboard in the test environment (the smoke test records what is copied instead).
- Desktop: drag and drop moves items between folders but doesn't reorder within a folder (order comes from file names and `seq`).
- Desktop: secrets are masked by exact value, so a secret inside base64 (basic auth header) is not masked in history.
- Desktop: no app icon yet (electron-builder uses the default).
- Import: Postman scripts are matched line by line against known patterns, not run. OpenAPI `application/octet-stream` bodies, cookie API keys and external `$ref` files are not supported. Parsing an 11 MB YAML spec (GitHub) takes about 4 s, most of it in the `yaml` library.
- Import: Postman OAuth 2.0 auth still becomes a bearer `{{token}}`, and `pm.*` scripts are converted to assertions/extracts rather than kept as scripts (MVP.md §7 wants them copied; M8).
- OAuth 2.0: no implicit or password grants, no device code; the CLI can't do authorization code.
- Client certificate passphrases are stored in `settings.json` in plain text (OS keychain is v2).
- Scripts are synchronous: no `fetch`, `setTimeout` or `await` inside a script; `at.sendRequest` is not there.
- Runner: "Re-run failed" reruns the failed requests for every iteration, not only the iterations where they failed. Runner options (iterations, retries, data file) are not remembered between app restarts.
- The cookie viewer shows cookie values unmasked (they are not secrets by declaration), and a `Cookie` header from the jar is not masked in history.
