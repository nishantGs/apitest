# apitest

**API testing that lives in your repository.** apitest is a desktop app and a CLI for building, sending and testing HTTP requests, like Postman, but your collections are plain YAML files you keep in git. The requests you build by hand in the app run unchanged as tests in CI. Teams can share collections through their own self-hosted server, with live sync and edit locks.

![apitest](docs/images/hero-dark.png)

- **Plain files.** One YAML file per request. Collections diff, review and merge like code, and secrets never land in them.
- **Desktop app.** Tabs, `{{variable}}` highlighting with hover values, assertions and extracts, a runner with data files and HTML reports, history, saved examples, code snippets, OAuth 2.0, cookies, proxies and client certificates.
- **CLI for CI.** `apitest run` runs the same collections, with JUnit, JSON and HTML reports and clear exit codes.
- **Import.** Postman collections and environments, OpenAPI 3 and Swagger 2.
- **Teams.** Shared workspaces on your own server: sign in with Google (or email), invite people as owners, editors or viewers. Saves sync by themselves, a request someone is editing is locked for others, and offline changes are sent later.

**→ New here? Read the illustrated [usage guide](docs/USAGE.md).**

| | |
| --- | --- |
| ![Request and response](docs/images/request-response.png) | ![Runner](docs/images/runner.png) |
| Send a request, see the response and its checks | Run a collection or folder, export a report |
| ![Workspaces](docs/images/workspaces.png) | ![Edit lock](docs/images/edit-lock.png) |
| Share a collection and invite your team | See who is editing what, live |

## Get started

**Windows installer:** run `apitest-setup-<version>.exe` (see [Installing on Windows](#installing-on-windows)).

**From source** (Node 22, Windows PowerShell or any shell):

```bash
npm install
npm run build
npm run desktop:dev          # the desktop app, with hot reload
```

On the welcome screen, choose **Try the sample collection** for a two-minute tour, or **Open or create** to open a folder.

**Try the CLI against the demo API:**

```bash
npm run demo:server          # terminal 1: a demo API on :4010
npm run demo:run             # terminal 2: runs examples/demo-collection
npm run demo:run:data        # the same, once per row of examples/data/users.csv, with an HTML report
```

**Share with your team:** run the sync server (`npm run server:start`, or Docker Compose for production: [deploy/README.md](deploy/README.md)), then in the app **Sign in** and **Workspaces**. See [Working as a team](docs/USAGE.md#10-working-as-a-team).

## Repository

```
packages/core   request engine: file format, variables, HTTP, assertions, runner, reports, import, sync
packages/cli    `apitest` command for terminals and CI
apps/desktop    Electron desktop app
apps/server     self-hosted sync server for shared workspaces
deploy/         Docker Compose setup and the self-hosting guide
docs/           usage guide, scripting reference, screenshots
examples/       demo API server, an example collection, import fixtures
```

| Command | |
| --- | --- |
| `npm test` | unit and end-to-end tests (run `npm run build` first after changing core) |
| `npm run desktop:test` | builds the app and drives it with Playwright (main and sync smoke tests) |
| `npm run desktop:dist` | Windows installer in `apps/desktop/release/` |
| `npm run docs:screenshots -w @apitest/desktop` | takes the screenshots in `docs/images/` again |

## Installing on Windows

Run `apitest-setup-<version>.exe`. It asks whether to install for you only (no admin rights needed) or for everyone, and where. It adds Start menu and desktop shortcuts, and an entry in Apps → Installed apps for uninstalling. Uninstalling never touches your collections or settings. The installer is not code-signed yet, so Windows SmartScreen may warn the first time: choose **More info → Run anyway**.

## Desktop app in brief

The [usage guide](docs/USAGE.md) walks through every screen with pictures; this is the short version.

**First run.** The welcome screen opens a collection folder, imports one, or creates the **sample collection** (a short tour against httpbin.org; `apitest init <dir> --sample` writes the same one). Collections you opened before are listed under **Recent**. Until you hide it, a **Getting started** checklist (pick an environment, send, save, run) ticks itself off as you go.

Requests open in tabs; each tab keeps its own edits and last response. Drag requests and folders in the sidebar to move them. The theme follows your system, or pick light or dark in the top bar. Shortcuts: **Ctrl+K** go to a request by name, **Ctrl+N** new request, **Ctrl+Enter** send, **Ctrl+S** save, **Ctrl+W** close the tab, **Ctrl+Tab** / **Ctrl+Shift+Tab** switch tabs.

Variables that requests extract (such as a login token) are kept for the rest of the session, so you can send requests one by one in order. The **Runner** runs the saved files the same way the CLI does: data files (CSV or JSON), iterations, a delay, retries, **failures only**, **re-run failed**, and HTML, JUnit or JSON reports. **History** keeps your last 500 sends (secrets masked): search, send again, or compare two responses.

**Saved responses.** "Save as example" keeps a response under a name next to its request (`01-login.examples/200-ok.yaml`, committed with the collection). "Save body…" writes a response body to a file exactly as received (binary bodies included). Each request's last response is kept in `.apitest/cache/` and shown again when you reopen it.

**Auth, scripts and code.** OAuth 2.0 (client credentials, or authorization code with PKCE in a sign-in window). Pre-request and post-response JavaScript ([docs/scripting.md](docs/scripting.md)), with a Console tab. Folder and collection pages hold a description, variables, auth and scripts for everything inside. **</>** turns a request into cURL, JavaScript, Python, C# or Go code, with secrets masked unless you tick "Show secrets".

**Cookies and network.** Cookies are kept per environment and sent back like a browser would; **Cookies** in the top bar shows and edits them. **Settings** sets the proxy (system, custom with a bypass list, or none), TLS checking, extra CA certificates and client certificates per host.

**Teams.** **Sign in** connects to your team's server (Google, Microsoft, another OpenID Connect provider, or email and password). **Workspaces** creates or joins workspaces, invites people and shares collections. A shared collection stays a normal folder on your disk and keeps itself in sync. See [Sync server](#sync-server-shared-workspaces-self-hosted) below.

## Collection layout

```
my-api/
  collection.yaml          # formatVersion, id, name, description, shared variables, default auth, scripts
  environments/
    local.yaml
    staging.yaml
  01-login.yaml            # a request
  users/                   # a folder
    folder.yaml            # optional: id, display name, seq, description, variables, auth and scripts for the folder
    01-create-user.yaml
    02-get-user.yaml
  .apitest/                # this machine only, ignored by git (has its own .gitignore)
    local.yaml             # local values, secrets, selected environment
    cookies.json           # the app's cookie jars, one per environment
    tokens.json            # OAuth 2.0 tokens the app fetched
```

Requests run in file name order, so number-prefix the files. A `seq:` field inside a file overrides that order.

Every collection, folder, request and environment has an `id` that never changes, even when the file is renamed or moved. Older files without ids still load: ids are derived from their paths until the next save writes them in.

### Request file

```yaml
name: Create user
method: POST
url: "{{baseUrl}}/users"
params:            # query string
  notify: "true"
headers:
  X-Request-Id: "{{$uuid}}"
auth:              # none | inherit (default) | bearer | basic | apikey | oauth2
  type: bearer
  token: "{{token}}"
body:              # none | json | text | form | multipart
  type: json
  content:
    name: Ram
    email: ram@example.com
assert:
  - status: 201
  - status: { in: [200, 201] }
  - responseTime: { lt: 800 }
  - header: content-type
    contains: application/json
  - jsonpath: $.id                 # exists
  - jsonpath: $.email
    matches: "@example\\.com$"
  - jsonpath: $.tags
    type: array
  - body: { notContains: error }
extract:           # saved as variables for later requests
  userId: $.id
  location: header:Location
scripts:           # JavaScript before and after the request (docs/scripting.md)
  post: |
    at.test('has an id', () => at.expect(at.response.json()).toHaveProperty('id'));
options:
  cookies: false   # don't send or store cookies for this request (default: true)
  verifyTls: false # override the TLS setting for this request
timeoutMs: 10000
retries:           # send again after a network error or one of these statuses
  count: 2         # (`retries: 2` alone retries network errors only)
  delayMs: 500     # first wait; it doubles each time (at most 30 s)
  statuses: [502, 503, 504]
```

**Assertion operators:** `equals`, `notEquals`, `exists`, `contains`, `notContains`, `matches` (regex), `lt`, `lte`, `gt`, `gte`, `in`, `type` (`string`, `number`, `boolean`, `array`, `object`, `null`).

**JSONPath supports:** `$.a.b`, `$.list[0]`, `$.list[-1]`, `$['key with spaces']`, `$.list[*].id`, `$.list.length`.

Other body types:

```yaml
body: { type: text, content: "<xml/>", contentType: application/xml }
body: { type: form, fields: { user: admin, pass: secret } }
body:
  type: multipart
  fields: { title: Report }
  files: { file: ./fixtures/report.pdf }   # relative to the collection folder
```

### OAuth 2.0

```yaml
auth:
  type: oauth2
  grant: client_credentials          # or authorization_code (PKCE)
  tokenUrl: "{{baseUrl}}/oauth/token"
  clientId: "{{clientId}}"
  clientSecret: "{{clientSecret}}"   # keep it in an environment as a secret
  scope: read write                  # optional; also audience
  clientAuth: body                   # send the client credentials in the body instead of Basic auth
  # authorization_code only:
  authUrl: https://login.example.com/authorize
  redirectUri: http://localhost:8765/callback
```

A token is fetched when a request first needs one, reused, and refreshed shortly before it expires (with the refresh token when the server gave one). Tokens are masked everywhere: responses, history, reports, snippets and logs. The app keeps them in `.apitest/tokens.json`; the CLI keeps them for the run. Authorization code needs a person to sign in, so it works in the app; the CLI explains that and fails the request. Put `auth` in `folder.yaml` or `collection.yaml` to use it for everything inside.

### Environment file

```yaml
id: 0193f2c1-7c2e-7b1a-9d3e-5f0a1b2c3d4e
name: staging
variables:
  - key: baseUrl
    value: https://staging.example.com
  - key: apiKey
    secret: true                 # the value is never written here
    description: Ask the team lead
  - key: debug
    value: "false"
    enabled: false               # ignored when resolving
```

Each variable has a **shared value** (in this file, committed to git) and can have a **local value** on your machine, in `.apitest/local.yaml`, which wins over the shared one. Secrets only ever have a local value: saving an environment moves any secret value out of the shared file. In CI, pass secrets with `--var apiKey=...` or reference an OS variable as `{{$env.STAGING_API_KEY}}`.

```yaml
# .apitest/local.yaml   (created automatically, never committed)
environments:
  0193f2c1-7c2e-7b1a-9d3e-5f0a1b2c3d4e:   # by environment id
    apiKey: sk_live_123
    baseUrl: http://localhost:3000        # local value overrides the shared value
collection:
  token: eyJhbGci...
activeEnvironment: 0193f2c1-7c2e-7b1a-9d3e-5f0a1b2c3d4e
```

The older format (`variables:` as a `key: value` map plus a `secrets:` list) still loads and is converted when saved.

### Variables

Use `{{name}}` in URLs, headers, params, bodies, auth and assertion values. When the same name is defined in more than one place, the higher one in this list wins:

1. values extracted during the run (or a single send in the app)
2. the current row of a data file (data-driven runs)
3. `--var key=value` on the CLI
4. the environment: local value if set, otherwise shared value
5. folder variables (`folder.yaml`) of the folders the request is in, the closest folder first: local value if set, otherwise shared value
6. `collection.yaml` variables: local value if set, otherwise shared value
7. globals: this computer only, set in the app (**⚙ → Globals**), never written into a collection. The CLI doesn't read them.

Folder variables are for values that belong to one part of an API, for example a `resource: users` that every request in `users/` uses, or a different `apiVersion` for one folder. Like environment variables they have a shared value (committed) and a local value, and secret ones are only ever stored locally:

```yaml
# users/folder.yaml
name: Users
description: Create, read and delete users
variables:
  - key: resource
    value: users
  - key: adminKey
    secret: true                 # the value stays in .apitest/local.yaml
auth:
  type: apikey
  key: X-Admin-Key
  value: "{{adminKey}}"
scripts:
  pre: { file: scripts/sign.js }
```

Built-in variables: `{{$uuid}}`, `{{$timestamp}}`, `{{$timestampMs}}`, `{{$isoTimestamp}}`, `{{$date:YYYY-MM-DD}}` (any mix of YYYY MM DD HH mm ss), `{{$randomInt}}`, `{{$randomString}}`, `{{$randomEmail}}`, `{{$env.NAME}}`.

In the app, `{{variables}}` in the URL, params, headers, auth, body and assertions are green when they resolve and red when they don't (built-ins are blue). Hover one to see its value and where it comes from (secrets show as dots); type `{{` for suggestions. The **⚙ Variables** window edits globals, collection variables and environments, each with a shared and a local value.

## CLI

```bash
apitest run ./my-api --env staging
apitest run ./my-api -e local --folder users --bail
apitest run ./my-api -e ci -r cli,junit,json,html -o reports/
apitest run ./my-api --var baseUrl=http://localhost:3000
apitest run ./my-api -e local --data users.csv -r html     # once per row; columns are {{variables}}
apitest run ./my-api -e local -n 5 --delay 200            # 5 iterations, 200 ms between requests
apitest run ./my-api -e ci --retries 2 --retry-on 502,503 # retry flaky requests (backoff from 500 ms)
apitest run ./my-api -e ci --save-responses ./responses   # every response body, byte for byte
apitest run ./my-api -e staging --proxy http://proxy:8080 --ca corp-root.pem
apitest run ./my-api -e local -k                          # self-signed test server
apitest run ./my-api -e mtls --cert client.pfx --cert-passphrase "$PFX_PASS"
apitest run ./my-api -e local --persist-vars              # keep what scripts set with at.environment.set

apitest init ./my-api
apitest init ./tour --sample                              # the sample collection (calls httpbin.org)
apitest check ./my-api                                    # nothing local (secrets, .apitest/) would be committed; exit 1 if so
apitest import-curl "curl -X POST https://x.io/a -d '{\"a\":1}'" -o ./my-api/new.yaml

apitest import my-api.postman_collection.json staging.postman_environment.json -o ./my-api
apitest import openapi.yaml -o ./petstore
apitest import prod.postman_environment.json -o ./my-api      # add environments to an existing collection
```

Exit codes: `0` everything passed, `1` a test failed, `2` usage or config error.

**Data-driven runs.** `--data` takes a CSV file (first line = column names; quote values that contain commas) or a JSON array of objects. The requests run once per row, and each column is a variable for that row, ranking above `--var`, the environment and the collection. Extracted values carry over from one iteration to the next. With `-n` larger than the number of rows, the rows repeat. Try it on the demo: `npm run demo:server`, then `npm run demo:run:data` (uses [examples/data/users.csv](examples/data/users.csv)).

**Reports.** `-r html` writes `report.html`: one self-contained file with the totals, then every request (grouped by iteration) with its checks, the request and response as sent and received, and its console. Failed requests start open, and a "Failures only" switch hides the rest. Secret values are masked in every report.

Without `--proxy`, the CLI uses `HTTPS_PROXY` / `HTTP_PROXY` and skips hosts listed in `NO_PROXY`. Cookies carry from one request to the next within a run (log in, then call), and are not kept after it. Redirects are followed (up to 10); `Authorization` and `Cookie` headers are not sent on to another host.

## Exporting a collection

In the desktop app, **Import / Export ▾ → Export collection…** (or right-click a folder → **Export folder…**) saves an **apitest bundle**: one `.apitest.json` file with the requests, folders, saved examples (binary bodies included) and the environments you pick. Opening it with Import rebuilds the same collection, with the same ids. Secret values and local values are never exported: secrets travel as empty variables.

## Importing from Postman, OpenAPI and Swagger

`apitest import` and the desktop app's **Import ▾** menu turn another tool's export into a new collection folder. Existing folders are never overwritten. The format is detected from the file contents.

| Source | What you get |
| --- | --- |
| **apitest bundle** (`.apitest.json`, from Export) | The collection exactly as exported: same files, ids, examples and environments. |
| **Postman collection v2.1 / v2.0** (Postman's "Export → Collection v2.1") | Folders (with their descriptions), requests, headers, query and path variables, every body mode (raw, form, form-data, GraphQL), collection variables, auth (folder auth stays on the folder) and **saved responses, which become saved examples**. OAuth 2.0 with client credentials or authorization code (with or without PKCE) becomes OAuth 2.0 auth. Common test-script lines become assertions and extracts, for example `pm.response.to.have.status(201)`, `pm.expect(pm.response.code).to.be.oneOf([...])`, `pm.expect(jsonData.name).to.eql("Ram")` and `pm.environment.set("token", jsonData.token)`. Scripts that can't be converted completely (and all pre-request, folder and collection scripts) are **kept, commented out**, marked "Imported from Postman: review", so nothing is lost and nothing breaks a run. |
| **Postman environment** | An environment file. Variables of type `secret` stay secret. |
| **OpenAPI 3.0 / 3.1, Swagger 2.0** (JSON or YAML) | One request per operation, in folders by tag (or by path segment when the spec has no tags). Path parameters become `{{variables}}`, request bodies come from the spec's examples or are generated from the schema, the first 2xx response becomes a status assertion, **response examples become saved examples**, security schemes become auth (OAuth 2.0 client credentials and authorization code flows included), and each server in a multi-server spec becomes an environment. |

Anything that can't be converted exactly is listed after the import: JavaScript that doesn't match a known pattern, OAuth implicit and password flows (converted to a bearer token you set yourself), digest and AWS auth, binary bodies, and Postman dynamic variables other than `{{$guid}}`, `{{$timestamp}}`, `{{$isoTimestamp}}` and `{{$randomInt}}`.

**Importing again.** Every imported request and folder remembers where it came from (`importedFrom:` in its YAML, e.g. `postman:<item id>` or `openapi:<operationId>`). Import a newer export of the same source with `apitest import <file> -o <collection> --update`, or in the app pick the file while the collection is open and choose **Update**. Matching requests are updated in place (same files and ids); whatever the source doesn't set, such as assertions or scripts you added, is kept. New requests, folders, examples and collection variables are added. Nothing is deleted: items no longer in the source are listed so you can remove them yourself.

Tested with the Petstore examples (Swagger 2 and OpenAPI 3), the GitHub REST API (1281 operations) and Stripe (612 operations).

### GitHub Actions

```yaml
- run: npx apitest run ./api-tests -e ci -r cli,junit
  env:
    STAGING_API_KEY: ${{ secrets.STAGING_API_KEY }}
- uses: mikepenz/action-junit-report@v4
  if: always()
  with: { report_paths: reports/junit.xml }
```

## Sync server (shared workspaces, self-hosted)

`apps/server` is the server for shared workspaces. It provides:
- **accounts:** email and password, optionally Google, Microsoft or any OpenID Connect provider
- **workspaces** with owners, editors and viewers, plus a personal **My Workspace** for every account
- **invitations**, sent by email when SMTP is set up. People whose email is proven (Google/Microsoft sign-in) are added at once
- **collections stored item by item**, with live change events and **edit locks** over WebSocket

In the app, sharing works like Postman: **Share** on a collection, type a colleague's email, and it shows up under **Shared** in their sidebar. Build the installer with `MAIN_VITE_APITEST_SERVER` set to your server's address, and people only have to sign in.

Each team runs its own (`deploy/docker-compose.yml`: server, PostgreSQL and Caddy for HTTPS). **Secrets and local values never leave your machine.** See [deploy/README.md](deploy/README.md) for setup and the API.

```bash
npm run build
APITEST_PGLITE_DIR=./server-data APITEST_PUBLIC_URL=http://localhost:3000 npm run server:start   # embedded database, no PostgreSQL needed
```

In the app, a shared collection stays a normal folder on your disk (so the runner, the CLI and git keep working) and syncs by itself:
- **Your saves:** each one goes up as just the requests that changed.
- **Teammates' saves:** they are written into your folder as they happen.
- **Editing:** a request someone is editing is read-only for the others, with their name.
- **Changes that can't go yet** (offline, someone's edit lock, view-only) wait on your computer and are sent later.
- **Presence:** teammates' initials show next to the request they have open.
- **Team runs:** runner results are shared with the workspace (names, statuses, times and failures; never bodies, headers or secrets).
- **Stop sharing:** turns the folder back into a plain collection, with the same ids.

How-to with screenshots: [How to collaborate](docs/COLLABORATION.md) (two people, step by step), and [Working as a team with git](docs/GIT.md).

## Roadmap

See [MVP.md](MVP.md) for the milestones.

- **Done:** core engine and CLI; desktop app; Postman, OpenAPI and Swagger import; apitest bundle export; ids and shared/local variables (M1); tabs and shortcuts (M2); variable highlighting and globals (M3); saved examples and binary responses (M4); OAuth 2.0, cookies, proxy, TLS and client certificates, code snippets (M5); sandboxed JavaScript scripts with a console (M6); data-driven runs, iterations, retries and HTML reports (M7); import of saved responses and re-import updates, Windows installer, first-run onboarding (M8); the self-hosted sync server (M10); the app on shared workspaces: sign-in with Google, workspaces and invitations, auto-sync and edit locks (M11).
- **Next:** presence and shared run history (M12), git integration in the app (M9).
- **v2:** GraphQL, WebSocket, gRPC, contract tests, mock server, OS keychain for secrets.
