# apitest

A lightweight API testing tool, similar to Postman but limited to the essentials. Collections are plain YAML files that you keep in git. The same engine runs in the desktop app and in the CLI, so the requests you build by hand also run as tests in CI.

```
packages/core   request engine: file format, variables, HTTP, assertions, runner, reports
packages/cli    `apitest` command for terminals and CI
apps/desktop    Electron app (Phase 1, not started yet)
examples/       demo API server and an example collection
```

## Quick start

```bash
npm install
npm run build
npm test

# try the example
npm run demo:server          # terminal 1: starts a demo API on :4010
npm run demo:run             # terminal 2: runs examples/demo-collection
```

## Collection layout

```
my-api/
  collection.yaml          # name, shared variables, default auth
  environments/
    local.yaml
    staging.yaml
  01-login.yaml            # a request
  users/                   # a folder
    folder.yaml            # optional: display name, seq
    01-create-user.yaml
    02-get-user.yaml
```

Requests run in file name order, so number-prefix the files. A `seq:` field inside a file overrides that order.

### Request file

```yaml
name: Create user
method: POST
url: "{{baseUrl}}/users"
params:            # query string
  notify: "true"
headers:
  X-Request-Id: "{{$uuid}}"
auth:              # none | inherit (default) | bearer | basic | apikey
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
timeoutMs: 10000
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

### Environment file

```yaml
name: staging
variables:
  baseUrl: https://staging.example.com
  apiKey: "{{$env.STAGING_API_KEY}}"   # read from an OS environment variable (CI secrets)
secrets:
  - apiKey                             # masked in CLI output and reports
```

### Variables

Use `{{name}}` in URLs, headers, params, bodies, auth and assertion values. When the same name is defined in more than one place, the higher one in this list wins:

1. values extracted during the run
2. `--var key=value` on the CLI
3. the environment
4. `collection.yaml` variables

Built-in variables: `{{$uuid}}`, `{{$timestamp}}`, `{{$timestampMs}}`, `{{$isoTimestamp}}`, `{{$randomInt}}`, `{{$env.NAME}}`.

## CLI

```bash
apitest run ./my-api --env staging
apitest run ./my-api -e local --folder users --bail
apitest run ./my-api -e ci -r cli,junit,json -o reports/
apitest run ./my-api --var baseUrl=http://localhost:3000

apitest init ./my-api
apitest import-curl "curl -X POST https://x.io/a -d '{\"a\":1}'" -o ./my-api/new.yaml
```

Exit codes: `0` everything passed, `1` a test failed, `2` usage or config error.

### GitHub Actions

```yaml
- run: npx apitest run ./api-tests -e ci -r cli,junit
  env:
    STAGING_API_KEY: ${{ secrets.STAGING_API_KEY }}
- uses: mikepenz/action-junit-report@v4
  if: always()
  with: { report_paths: reports/junit.xml }
```

## Roadmap

- **Phase 0 (done):** core engine and CLI.
- **Phase 1:** Electron desktop app with a request builder, response viewer, collection tree, environment editor, history and runner.
- **v1.1:** Postman and OpenAPI import, code snippets, cookie storage, OAuth2 client credentials.
- **v1.2:** sandboxed JavaScript scripts, data-driven runs (CSV/JSON), retries, HTML reports.
- **v2:** GraphQL, WebSocket, gRPC, contract tests, mock server, OS keychain for secrets.
