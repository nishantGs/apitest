# Using apitest

A practical guide to the desktop app, from your first request to sharing a collection with your team. For the file format, every CLI flag and the import details, see the [README](../README.md); for scripts, see [scripting.md](scripting.md).

> The screenshots come from the real app (`npm run docs:screenshots -w @apitest/desktop` takes them again).

**Contents**

1. [Install and first start](#1-install-and-first-start)
2. [Collections, folders and requests](#2-collections-folders-and-requests)
3. [Sending a request](#3-sending-a-request)
4. [Environments and variables](#4-environments-and-variables)
5. [Checking responses: assertions and extracts](#5-checking-responses-assertions-and-extracts)
6. [Running a whole collection](#6-running-a-whole-collection)
7. [History and saved examples](#7-history-and-saved-examples)
8. [Code snippets and cURL](#8-code-snippets-and-curl)
9. [Importing from Postman, OpenAPI and Swagger](#9-importing-from-postman-openapi-and-swagger)
10. [Working as a team](#10-working-as-a-team)
11. [Running tests in CI](#11-running-tests-in-ci)
12. [Keyboard shortcuts](#12-keyboard-shortcuts)
13. [Troubleshooting](#13-troubleshooting)

---

## 1. Install and first start

**Windows installer.** Run `apitest-setup-<version>.exe`. Choose to install for yourself only (no admin rights needed) or for everyone. The installer isn't code-signed yet, so SmartScreen may warn the first time: choose **More info → Run anyway**. Uninstalling never removes your collections or settings.

**From the source code** (developers):

```powershell
npm install
npm run build
npm run desktop:dev
```

The welcome screen offers three ways in:

![Welcome screen](images/welcome.png)

| Card | What it does |
| --- | --- |
| **Open or create** | Opens a folder that has a `collection.yaml`. An empty folder becomes a new collection. |
| **Import** | Turns a Postman, OpenAPI or Swagger file, or an apitest bundle, into a new collection ([section 9](#9-importing-from-postman-openapi-and-swagger)). |
| **Try the sample collection** | Writes a small tour against httpbin.org and opens it, with a **Getting started** checklist. |

**Sign in** and **Workspaces** at the top right are for working as a team ([section 10](#10-working-as-a-team)). You don't need them on your own.

## 2. Collections, folders and requests

A collection is a plain folder of YAML files, so it fits in git:

```
my-api/
  collection.yaml          # name, shared variables, default auth and scripts
  environments/local.yaml  # one file per environment
  01-login.yaml            # one file per request
  users/                   # a folder
    folder.yaml            # optional: folder description, variables, auth, scripts
    01-create-user.yaml
  .apitest/                # this computer only (secrets, local values, caches); never committed
```

In the sidebar:

- **+** creates a request or a folder. Right-click an item to **rename**, **duplicate**, **move**, **delete** (to the Recycle Bin) or **export** it.
- **Drag** requests and folders to move them between folders.
- **Click a folder** (or the collection's name) to open its page: a description, plus variables, auth and scripts for everything inside it.
- Requests run in file-name order, which is why files start with `01-`, `02-`.

Requests open in **tabs**. Each tab keeps its own unsaved edits and its last response. A dot marks unsaved changes; **Ctrl+S** writes the request back to its YAML file.

## 3. Sending a request

![A request and its response](images/request-response.png)

1. Pick an **environment** in the top bar (here `local`).
2. Choose the **method**, type the **URL** and fill in the tabs: **Params**, **Headers**, **Body** (JSON, text, form, multipart), **Auth** and so on.
3. Press **Send** or **Ctrl+Enter**.

The response panel shows the status, time and size, then the body (formatted or raw), the headers, the **Tests** (assertion results) and the **Console** (what scripts logged).

`{{variables}}` are coloured as you type: **green** when they resolve, **red** when they don't, **blue** for built-ins like `{{$uuid}}`. Hover one to see its value and where it comes from. Type `{{` for suggestions.

**Auth** can be set on a request, a folder or the whole collection. The default is *inherit*, which uses the closest folder's or the collection's auth. Bearer, Basic, API key and OAuth 2.0 are supported. For OAuth 2.0, **Get new token** fetches a token with client credentials, or opens the provider's sign-in for authorization code with PKCE.

## 4. Environments and variables

**⚙ (Variables)** in the top bar edits globals, collection variables and environments:

![Variables window](images/variables.png)

Every variable has two values:

- **Shared value:** saved in the collection's files and committed, so the whole team gets it.
- **Local value:** saved only on this computer, in `.apitest/local.yaml`. It overrides the shared value for you.

Tick **Secret** for passwords, keys and tokens. A secret's value is only ever stored locally, never in the shared files. It is masked (`••••`) in history, reports, code snippets and copied cURL.

When the same name is defined in several places, the most specific wins: values extracted during the run, then a data-file row, then the environment, then the folders (closest first), then the collection, then globals.

## 5. Checking responses: assertions and extracts

The **Assertions** tab lists the checks a response must pass. The **Tests** tab of the response shows the results:

![Assertions and their results](images/assertions.png)

Each check has a target (status, header, JSONPath, body or response time), an operator (`equals`, `contains`, `matches`, `lt`, `in`, `type`…) and an expected value. In the YAML file they look like this:

```yaml
assert:
  - status: 201
  - jsonpath: $.name
    equals: "{{fullName}}"
  - responseTime: { lt: 800 }
```

The **Extract** tab saves values from the response as variables for later requests, for example `token: $.token` after a login. For anything more complex, the **Scripts** tab runs JavaScript before and after the request ([scripting.md](scripting.md)).

## 6. Running a whole collection

**Runner** (top bar) runs the saved requests in order, exactly as the CLI does:

![Runner](images/runner.png)

- Run everything, or one **folder**.
- Pick a **data file** (CSV or JSON) to run once per row. Each column becomes a `{{variable}}`.
- Set **iterations**, a **delay** between requests and **retries** for flaky endpoints.
- **Failures only** hides passing requests; **Re-run failed** runs just those again.
- **Export** the results as an HTML report (one self-contained file), JUnit XML or JSON. Secrets are masked in every report.

## 7. History and saved examples

**History** keeps your last 500 sends, with secrets masked. Search it, open an entry, **send it again**, or tick two entries to **compare** their responses side by side.

![History](images/history.png)

**Save as example** (on a response) keeps that response under a name next to its request. It is committed with the collection, so teammates see the same examples. **Save body…** writes a response body to a file exactly as received (PDFs and images too).

## 8. Code snippets and cURL

The **</>** button next to Save turns the request into code: cURL, JavaScript `fetch`, Python `requests`, C# `HttpClient` or Go. Secrets stay masked unless you tick **Show secrets**.

![Code snippets](images/snippets.png)

The other way round, **Import / Export ▾ → cURL command…** turns a pasted cURL command into a request. **Copy as cURL** on a response copies what was sent.

## 9. Importing from Postman, OpenAPI and Swagger

**Import / Export ▾ → Postman, OpenAPI or Swagger file…** shows what was found before anything is written:

![Import preview](images/import.png)

- **Postman collections** (v2.0/v2.1): folders, requests, bodies, auth, variables and saved responses. Common test lines become assertions; other scripts are kept, commented out, for you to review.
- **Postman environments:** added to the open collection.
- **OpenAPI 3 / Swagger 2:** one request per operation, in folders by tag, with example bodies, status checks, auth and one environment per server.
- **apitest bundles** (`.apitest.json`, from **Export collection…**): the collection exactly as it was exported.

Importing a newer version of the same file into the collection it came from **updates** it. Your own assertions and scripts are kept, and nothing is deleted.

## 10. Working as a team

> The step-by-step guide with screenshots of two people working together is [How to collaborate](COLLABORATION.md).

There are two ways to share a collection.

**With git.** Keep the collection folder in a repository. Everything shared (requests, environments, examples) is committed; `.apitest/` (secrets, local values, tokens) ignores itself. Teammates clone it and open the folder. The app shows the branch and your changes, notices pulls and checkouts by itself, reports merge conflicts, and checks that nothing local is about to be committed. It never commits, pulls or pushes for you. See [Working as a team with git](GIT.md).

**With a workspace on your team's apitest server**, like sharing in Postman. The collections stay in sync by themselves, with accounts, roles and edit locks. Someone in your team runs the server: see [deploy/README.md](../deploy/README.md).

### Sign in

**Sign in** (top right). If your company built the app with its server address, you just sign in. Otherwise enter the server address and click **Connect** first. Then **Sign in with Google** (or another provider your server offers), or use email and password:

![Sign in](images/account-sign-in.png)

**Sign in with Google** opens your browser. Sign in there, and the app picks it up by itself; nothing needs to be copied back. Your session is stored encrypted on this computer.

### Share a collection and invite people

With your collection open, click **Share** next to its name in the sidebar (or **Share…** in the collection's **⋯** menu):

![Share: pick a team workspace](images/share-choose.png)

1. Pick a team workspace, or **+ New team workspace…** and give it a name. **Share** puts the collection there. Everyone in a workspace sees all of its collections.
2. Under **Invite people**, enter a teammate's email, choose **Can edit** or **Can view**, then **Invite**.

![Share: invite people](images/share.png)

What happens next depends on your teammate:

- **They already use apitest with Google or Microsoft** (or used an invitation before): they're added right away. The collection appears under **Shared** in their sidebar.
- **Otherwise** they get an invitation. If your server sends email, it's emailed to them. If not, **Copy link** and send it yourself.

**Keep in My Workspace** keeps a collection on the server only for you, for example to have it on your other computers. Every account has **My Workspace**, and nobody else can be invited into it. To share a collection from there later, open **Share**, pick a team workspace and click **Move and share**.

**Workspaces** (top right) is where owners manage a workspace: members, roles, open invitations, and creating or joining workspaces.

![Workspaces](images/workspaces.png)

| Role | Can |
| --- | --- |
| **Viewer** | open collections and receive changes; their own edits stay on their computer |
| **Editor** | also change collections |
| **Owner** | also invite people, change roles and remove members |

**Your teammate** signs in with the invited email (Google works too). If they got a link, they click **Paste an invitation link** under **Shared** in the sidebar (or on the welcome screen). Then they click the collection under **Shared** to open it. The first time, it's downloaded into `Documents\apitest\<workspace>\`; after that, the same click opens that folder.

### Everyday work: it syncs by itself

Once a collection is shared, there is nothing to upload or download:

- **Your saves go up on their own** (about half a second after **Ctrl+S**), and only the requests you changed are sent.
- **Teammates' saves come in on their own**, usually within a second or two, with a short notice. Your unsaved edits are never touched.

![A teammate's change arrives](images/live-update.png)

- **Editing a request locks it for everyone else.** They see **🔒 your name** in the sidebar, and the request opens read-only for them until you save. They can still read and send it.

![A request someone else is editing](images/edit-lock.png)

- **If a change can't be sent right away**, it isn't lost. A bar says how many changes are waiting and why, and the app sends them by itself later:
  - you're **offline**
  - someone else is **editing** that request
  - you're a **viewer**
- If two people change *different* requests at the same time, both changes are kept. For the *same* request (which the locks normally prevent), the last save wins.

**Secrets and local values never leave your computer.** Teammates get the variable (marked secret) without its value and fill in their own.

### See who's here

In a shared collection, the sidebar shows teammates' initials next to the request they have open, and next to the **Share** button while they have the collection open. A request someone else is looking at says **Also here: <name>** above its URL. Hover over the initials to see the names.

![Who is viewing a request](images/presence.png)

### Team runs

When you run a shared collection in the **Runner**, the results are shared with the workspace. Untick **Share results with <workspace>** to keep a run to yourself. **Team runs**, below the results, lists everyone's runs: who ran it, when, with which environment, and how many requests passed. Click a run to see what failed.

![Team runs](images/team-runs.png)

A shared run holds names, URLs, status codes, times and failure messages. It never includes response bodies, headers or secret values. The server keeps the last 200 runs per collection.

### Stop sharing

**Share → Stop sharing…** turns the folder back into a normal collection. The files and their ids stay as they are, so git, the runner and the CLI keep working; it just stops syncing. Tick **Also delete it from <workspace>** to remove it from the workspace for everyone (editors and owners only). Without that, it stays in the workspace for the others.

This also works the other way round: a collection you keep in git can be shared (**Share**) and later unshared (**Stop sharing**), and its ids stay the same throughout.

## 11. Running tests in CI

The CLI runs the same files:

```bash
npx apitest run ./my-api -e staging -r cli,junit,html -o reports/
```

Exit code `0` means everything passed, `1` that a test failed, and `2` a usage or setup error. Pass secrets as `--var apiKey=$API_KEY` or reference OS variables as `{{$env.API_KEY}}`. All flags are in the [README](../README.md#cli).

## 12. Keyboard shortcuts

| Keys | Action |
| --- | --- |
| **Ctrl+Enter** | Send |
| **Ctrl+S** | Save the request |
| **Ctrl+K** | Go to a request by name |
| **Ctrl+N** | New request |
| **Ctrl+W** | Close the tab |
| **Ctrl+Tab / Ctrl+Shift+Tab** | Next / previous tab |

## 13. Troubleshooting

| Problem | What to do |
| --- | --- |
| A `{{variable}}` is red | It isn't defined for the selected environment. Hover it to see why, or add it in **⚙ Variables**. |
| "Could not reach the server" when signing in | Check the address with whoever runs the server; `https://<server>/api/health` should answer in a browser. |
| "This server only creates accounts for people who were invited" | Ask a workspace owner for an invitation to the email you sign in with. |
| "N changes not shared yet" | Read the reason in the bar. Offline or someone's edit lock: wait, it's sent by itself. View only: ask an owner for the editor role. |
| SmartScreen blocks the installer | **More info → Run anyway** (the installer isn't code-signed yet). |
| Something looks wrong with syncing | Start the app with `APITEST_DEBUG_SYNC=C:\temp\sync.log` set to get a log of what it sent and received. |
