# Scripts

Scripts are small pieces of JavaScript that run before a request is sent (**pre-request**) or after its response arrives (**post-response**). Use them for what declarative assertions can't do: sign a request, compute a value, check something across several fields, or pass data to the next request.

Scripts run the same way in the desktop app and in the CLI.

## Where scripts live

A request, a folder and the collection can each have a pre-request and a post-response script:

```yaml
# 01-create-payment.yaml
name: Create payment
method: POST
url: "{{baseUrl}}/payments"
body:
  type: json
  content: { amount: 10 }
scripts:
  pre: |
    at.request.headers['X-Request-Id'] = at.uuid();
  post: |
    at.test('payment created', () => {
      at.expect(at.response.status).toBe(201);
      at.expect(at.response.json()).toHaveProperty('id');
    });
    at.environment.set('paymentId', at.response.json().id);
```

Folders put them in `folder.yaml`, the collection in `collection.yaml`, with the same `scripts:` key. In the app: the request's **Scripts** tab; for a folder or the collection, click it in the sidebar to open its page and use its **Scripts** tab.

A script can also come from a file, relative to the collection folder, so several requests can share it and your editor can lint it:

```yaml
scripts:
  pre: { file: scripts/sign.js }
```

The file must be inside the collection folder.

### Run order

For each request:

1. pre-request scripts: **collection → folders (outermost first) → request**
2. the request is sent
3. assertions and extracts from the request file
4. post-response scripts: **request → folders (innermost first) → collection**

If a pre-request script throws, the request is not sent and the result shows `Pre-request script (<where>) failed: <message>`. If a post-response script throws, the result gets a failing check `Script error (<where>)`.

## Limits and sandbox

Scripts run in [QuickJS](https://bellard.org/quickjs/) compiled to WebAssembly, not in Node:

- no `require`/`import`, files, network, timers or environment variables; only the `at` API, `console` and standard JavaScript (`JSON`, `Math`, `Date`, `RegExp`, …)
- a script is stopped after **5 seconds** (`Script stopped: it ran longer than 5 s (an endless loop?)`)
- and when it uses more than **64 MB** of memory

## The `at` API

### Request (pre-request)

`at.request` is the request about to be sent, with variables already resolved. Change it and the changes are sent:

| | |
| --- | --- |
| `at.request.method` | `'GET'`, `'POST'`, … |
| `at.request.url` | full URL, query string included |
| `at.request.headers` | object; add, change or `delete` headers |
| `at.request.body` | the body as text (a JSON body is its JSON text, a form body is `a=1&b=2`; `null` for no body or multipart). Setting it replaces the body |

`{{variables}}` set by a pre-request script are resolved again after it runs, so a script can set `signature` and the request can use `{{signature}}` in a header.

### Response (post-response)

| | |
| --- | --- |
| `at.response.status` | `200` |
| `at.response.statusText` | `'OK'` |
| `at.response.headers` | object, lower-case names |
| `at.response.header(name)` | one header, any case |
| `at.response.timeMs` | response time |
| `at.response.text()` | the body as text |
| `at.response.json()` | the body parsed as JSON (throws if it isn't JSON) |

`at.phase` is `'pre'` or `'post'`.

### Variables

| | |
| --- | --- |
| `at.variables.get(name)` / `.has(name)` | any variable, resolved the usual way (runtime > data > `--var` > environment > folders, closest first > collection > globals) |
| `at.variables.set(name, value)` | a runtime value for the rest of this run (in the app: the rest of the session), like an extract |
| `at.variables.replaceIn(text)` | resolves `{{…}}` in a string |
| `at.environment.get/has/set` | the selected environment's variables |
| `at.collection.get/has/set` | the collection's variables |
| `at.globals.get/has/set` | global variables (in the app: **⚙ → Globals**, this computer only) |

`at.environment.set` and `at.collection.set` change the value for the rest of the run, and are **saved as local values** (`.apitest/local.yaml`, this machine only, never committed):

- in the app, always;
- in the CLI, only with `--persist-vars`; otherwise they last for the run.

They never change the shared environment or collection files. If the variable is declared `secret`, its new value is masked like any other secret.

`at.globals.set` changes a global for the rest of the run, and in the app saves it to your globals (adding it if it doesn't exist). The CLI has no globals of its own, so there they last for the run only.

Folder variables can be read (`at.variables.get`) but not set from a script: a request can be in several folders, so "the folder" would be ambiguous. Use `at.variables.set` for a value the next requests need.

### Tests

```js
at.test('status is 200', () => {
  at.expect(at.response.status).toBe(200);
});
```

Each `at.test` becomes one check next to the request's assertions (Tests tab, runner, JUnit and JSON reports). A test fails when its function throws, so plain `throw new Error('...')` works too.

`at.expect(actual)` matchers:

| Matcher | Passes when |
| --- | --- |
| `.toBe(x)` | `Object.is(actual, x)` |
| `.toEqual(x)` | deep equality |
| `.toContain(x)` | a string contains `x`, or an array has an item equal to `x` |
| `.toMatch(re)` | `re` (a RegExp or a string) matches |
| `.toBeGreaterThan(n)` / `.toBeGreaterThanOrEqual(n)` | |
| `.toBeLessThan(n)` / `.toBeLessThanOrEqual(n)` | |
| `.toHaveProperty(path[, value])` | `path` like `'data.items[0].id'` exists (and equals `value`) |
| `.toBeType(t)` | `t` is `string`, `number`, `boolean`, `array`, `object`, `null` or `undefined` |
| `.toBeTruthy()` / `.toBeFalsy()` | |

Put `.not` before any matcher to negate it: `at.expect(body.errors).not.toBeTruthy()`.

### Helpers

| | |
| --- | --- |
| `at.uuid()` | a random UUID v4 |
| `at.base64.encode(text)` / `.decode(text)` | UTF-8 text ↔ base64 |
| `at.crypto.sha256(text[, 'hex' \| 'base64'])` | hash (hex by default) |
| `at.crypto.hmacSha256(key, text[, 'hex' \| 'base64'])` | HMAC-SHA256 (hex by default) |
| `at.crypto.sha512(text[, 'hex' \| 'base64'])` | SHA-512 hash (hex by default) |
| `at.crypto.hmacSha512(key, text[, 'hex' \| 'base64'])` | HMAC-SHA512 (hex by default) |

### Console

`console.log`, `console.info`, `console.warn` and `console.error` write to the **Console** tab of the response (and to the runner's details). The CLI prints them under the request:

```
✓ POST Create payment  201  48 ms
    › [request] signed at 1731920000000
```

Logged text is masked like everything else: secret values show as `****`.

## Examples

### Sign a request with HMAC

```js
// pre-request
const timestamp = String(Date.now());
at.request.headers['X-Timestamp'] = timestamp;
at.request.headers['X-Signature'] = at.crypto.hmacSha256(
  at.environment.get('signingKey'),   // a secret variable
  timestamp + '.' + at.request.body,
);
```

### Log in once, then reuse the token

```js
// collection pre-request script
if (!at.variables.has('token')) console.warn('No token yet: send "Login" first');
```

```js
// Login, post-response
at.environment.set('token', at.response.json().token);
```

### Check every item in a list

```js
at.test('all users have an email', () => {
  for (const u of at.response.json()) at.expect(u.email).toMatch(/@/);
});
```
