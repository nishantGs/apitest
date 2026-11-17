# apitest – notes for Claude Code

A lightweight Postman-style API testing tool. Plain YAML collections kept in git, one engine shared by a CLI and an Electron desktop app. The primary dev machine is **Windows**, so everything must work in PowerShell.

## Commands
- `npm install`: install all workspaces
- `npm run build`: `tsc -b` for core and cli. Run it after changing core, because the CLI imports the built `dist/`
- `npm test`: vitest, unit and end-to-end tests (e2e starts `examples/demo-server.mjs` on a random port)
- `npm run demo:server`, then `npm run demo:run`: manual end-to-end check on port 4010
- `node packages/cli/dist/index.js --help`

## Layout
- `packages/core/src/`
  - `types.ts`: all shared types (RequestDef, Assertion, RunSummary, ...)
  - `collection.ts`: load/save YAML collections, `normalizeRequest`, `serializeRequest`, `flattenRequests`
  - `variables.ts`: `VariableScope` (runtime > overrides > env > globals > collection), `{{var}}` resolution, dynamic `{{$uuid}}` and `{{$env.X}}`
  - `executor.ts`: `prepareRequest` (resolve vars, auth, body) and `sendRequest` (undici)
  - `assertions.ts`: YAML shorthand parse/serialize, evaluation, `extractValue`
  - `jsonpath.ts`: small JSONPath subset, no dependency
  - `runner.ts`: `runRequest` (single send, used by the UI's Send button) and `runCollection`
  - `curl.ts`: cURL import and export
  - `reporters.ts`: JUnit XML and JSON reports (secrets masked)
- `packages/cli/src/index.ts`: `run`, `init` and `import-curl` via `node:util` parseArgs. Exit codes: 0 pass, 1 test failure, 2 usage error
- `apps/desktop/`: Electron app, **not started** (Phase 1)
- `examples/`: demo API server and an example collection; the e2e tests depend on both

## Decisions (don't undo without asking)
- HTTP goes through undici `request` with a redirect interceptor, **not `fetch`**. `fetch` blocks some ports (for example 6000) and some headers.
- Core is Node-only. In Electron it must run in the **main process** and the UI calls it over IPC. Never send requests from the renderer, where CORS would block them.
- The YAML format is the public contract. Keep `serializeRequest` output readable and round-trippable (there's a test for that).
- Assertions are declarative in the MVP. JavaScript scripting is planned for v1.2, in a sandbox.
- ESM everywhere (`"type": "module"`, NodeNext). Relative imports in TS use `.js` extensions.
- Paths inside a collection are always stored with `/`. Convert with `path.sep` when reading from disk.

## Phase 1: Electron desktop app (next)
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
- **v1.1:** Postman v2.1 and OpenAPI import, code snippets, cookie storage, OAuth2 client credentials, HTTP proxy and "skip TLS verification" options.
- **v1.2:** sandboxed JS scripts, data-driven runs, retries, HTML report.
- **v2:** GraphQL, WebSocket, gRPC, contract tests, mock server, OS keychain for secrets.

## Known gaps
- The CLI shows folder directory names instead of the `name` from `folder.yaml`.
- No proxy, client certificate or insecure-TLS options yet.
- A multipart body in `toCurl` exports as a text preview, not as `-F` flags.
