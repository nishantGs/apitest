export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type Body =
  | { type: 'none' }
  | { type: 'json'; content: unknown }
  | { type: 'text'; content: string; contentType?: string }
  | { type: 'form'; fields: Record<string, string> }
  /** files: field name -> file path (relative to the collection root) */
  | { type: 'multipart'; fields?: Record<string, string>; files?: Record<string, string> };

export type Auth =
  | { type: 'none' }
  | { type: 'inherit' }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'apikey'; key: string; value: string; in?: 'header' | 'query' }
  | OAuth2Auth;

/**
 * OAuth 2.0. The access token is fetched (and refreshed) automatically and
 * kept on this machine only, never in collection files.
 */
export interface OAuth2Auth {
  type: 'oauth2';
  /** client_credentials works everywhere; authorization_code needs the app (a sign-in window). */
  grant: 'client_credentials' | 'authorization_code';
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  audience?: string;
  /** How the client authenticates at the token endpoint. Default: HTTP Basic. */
  clientAuth?: 'basic' | 'body';
  /** authorization_code only: the sign-in page. */
  authUrl?: string;
  /** authorization_code only: where the provider sends the code back. */
  redirectUri?: string;
  /** authorization_code only: use PKCE (S256). Default true. */
  pkce?: boolean;
}

/** Per-request switches. Missing = the app or CLI default. */
export interface RequestOptions {
  /** Send and store cookies for this request. Default true. */
  cookies?: boolean;
  /** Check the server's TLS certificate. Overrides the global setting when set. */
  verifyTls?: boolean;
}

/**
 * Send the request again when it fails with a network error (connection
 * refused, timeout) or answers with one of `statuses`. The wait doubles after
 * every attempt: delayMs, 2 × delayMs, 4 × delayMs, ... (at most 30 s).
 * In YAML, `retries: 2` is short for `{ count: 2 }`.
 */
export interface RetryPolicy {
  /** Extra attempts after the first one. 0 = no retries. */
  count: number;
  /** Wait before the first retry. Default 500 ms. */
  delayMs?: number;
  /** Status codes that are worth another try, e.g. [502, 503, 504]. Network errors always are. */
  statuses?: number[];
}

/** JavaScript run before the request or after the response. Inline code, or a file in the collection. */
export type ScriptSource = string | { file: string };

export interface ScriptSet {
  pre?: ScriptSource;
  post?: ScriptSource;
}

export interface ScriptLog {
  level: 'log' | 'info' | 'warn' | 'error';
  message: string;
  /** Which script wrote it, e.g. "request post" or "folder Users pre". */
  source: string;
}

/** 'script' results come from at.test() in a script; they are never written in YAML. */
export type AssertionTarget = 'status' | 'responseTime' | 'header' | 'jsonpath' | 'body' | 'script';
export type AssertionOp =
  | 'equals'
  | 'notEquals'
  | 'exists'
  | 'contains'
  | 'notContains'
  | 'matches'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'in'
  | 'type';

export const ASSERTION_OPS: AssertionOp[] = [
  'equals', 'notEquals', 'exists', 'contains', 'notContains', 'matches', 'lt', 'lte', 'gt', 'gte', 'in', 'type',
];

/** Normalized assertion. The YAML shorthand is converted into this form when loading. */
export interface Assertion {
  target: AssertionTarget;
  /** header name or JSONPath expression */
  path?: string;
  op: AssertionOp;
  expected: unknown;
}

export interface RequestDef {
  /**
   * Stable identity (UUID v7). Never changes, even when the file is renamed or moved.
   * The loader always fills it in; it is only missing for requests that were never saved.
   */
  id?: string;
  name: string;
  /** Sort key inside its folder. Lower runs first; falls back to file name. */
  seq?: number;
  method: HttpMethod;
  url: string;
  params?: Record<string, string>;
  headers?: Record<string, string>;
  body?: Body;
  auth?: Auth;
  assert?: Assertion[];
  /** variable name -> JSONPath (or `header:<name>`, `status`) */
  extract?: Record<string, string>;
  timeoutMs?: number;
  /** Overrides the run's retry setting for this request. */
  retries?: RetryPolicy;
  options?: RequestOptions;
  scripts?: ScriptSet;
  /**
   * Where an imported request came from, e.g. "postman:<item id>" or
   * "openapi:<operationId>". Importing the same source again updates this
   * request instead of adding a copy.
   */
  importedFrom?: string;
}

/** A request as it lives on disk inside a collection. */
export interface RequestItem {
  kind: 'request';
  /** Path relative to the collection root, e.g. "users/create-user.yaml" */
  path: string;
  request: RequestDef;
  /** Saved responses next to the request file, if any. */
  examples?: ExampleSummary[];
}

/** What the sidebar needs to list a saved example. */
export interface ExampleSummary {
  id: string;
  name: string;
  status?: number;
  savedAt?: string;
}

export interface FolderItem {
  kind: 'folder';
  id: string;
  name: string;
  path: string;
  /** Sort key among its siblings. */
  seq?: number;
  /** Auth for everything inside. Missing or `inherit` means use the parent's. */
  auth?: Auth;
  /** Scripts around every request inside. */
  scripts?: ScriptSet;
  /**
   * Variables for everything inside (subfolders included). They rank between
   * the environment and the collection; an inner folder beats an outer one.
   */
  variables?: Variable[];
  /** Free text shown on the folder's Overview tab. */
  description?: string;
  /** Source of an imported folder (see RequestDef.importedFrom). */
  importedFrom?: string;
  items: CollectionItem[];
}

export type CollectionItem = RequestItem | FolderItem;

/**
 * A variable as stored in shared files (collection.yaml, environments/*.yaml).
 * Its *local* value, if any, lives in .apitest/local.yaml and wins over `value`.
 * Secrets never have a `value` in shared files; their value is only ever local.
 */
export interface Variable {
  key: string;
  /** Shared value: committed to git, synced later. */
  value?: string;
  secret?: boolean;
  /** Disabled variables are ignored when resolving. Default true. */
  enabled?: boolean;
  description?: string;
}

export interface Environment {
  id: string;
  name: string;
  variables: Variable[];
  /** File it was loaded from, relative to the collection root. */
  path?: string;
}

/** An environment that may not have been saved yet (no id). */
export type EnvironmentInput = Omit<Environment, 'id'> & { id?: string };

/** Values that only exist on this machine: never committed, never synced. Stored in .apitest/local.yaml. */
export interface LocalState {
  /** Local variable values per environment id. */
  environments: Record<string, Record<string, string>>;
  /** Local values of collection variables. */
  collection: Record<string, string>;
  /** Local values of folder variables, per folder id. */
  folders?: Record<string, Record<string, string>>;
  /** Environment id selected in the app. */
  activeEnvironment?: string;
}

/**
 * A change to local state. `environments` merges per environment id and key;
 * null removes a key (or a whole environment's values).
 */
export interface LocalStatePatch {
  environments?: Record<string, Record<string, string | null> | null>;
  collection?: Record<string, string | null>;
  /** Per folder id, like `environments`. */
  folders?: Record<string, Record<string, string | null> | null>;
  activeEnvironment?: string | null;
}

export const FORMAT_VERSION = 1;

/** Everything in collection.yaml. */
export interface CollectionMeta {
  id: string;
  name: string;
  variables: Variable[];
  auth?: Auth;
  /** Scripts around every request in the collection. */
  scripts?: ScriptSet;
  /** Free text shown on the collection's Overview tab. */
  description?: string;
}

export interface Collection extends CollectionMeta {
  /** Absolute path to the collection folder. */
  root: string;
  /** Format the files were written in. Older formats are migrated in memory and on save. */
  formatVersion: number;
  items: CollectionItem[];
  environments: Environment[];
  /** This machine's local values (.apitest/local.yaml). */
  local: LocalState;
  /** Files that could not be loaded. */
  errors: { path: string; message: string }[];
}

/** A response saved under a name next to its request (`<request>.examples/<name>.yaml`). */
export interface SavedExample {
  id: string;
  name: string;
  savedAt: string;
  /** The resolved request as sent, secrets masked. */
  request: { method: HttpMethod; url: string; headers: Record<string, string>; body?: string };
  response: {
    status: number;
    statusText?: string;
    headers: Record<string, string>;
    timeMs?: number;
    /** Text body (when small enough to keep inline). */
    body?: string;
    /** File next to the example holding the body: large text, or binary bytes exactly as received. */
    bodyFile?: string;
    binary?: boolean;
  };
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  /** The body as text. Empty for binary bodies (see `binary`). */
  body: string;
  /** Parsed JSON body, if the body is valid JSON. */
  json?: unknown;
  /** True for bodies that are not text (PDF, images, invalid UTF-8): use `raw` for those. */
  binary?: boolean;
  /**
   * The exact bytes received. Non-enumerable on purpose: JSON reports, history
   * and IPC never serialize it by accident. Read it in-process (saving a body).
   */
  readonly raw?: Uint8Array;
  sizeBytes: number;
  timeMs: number;
}

/** The request after variables are substituted, exactly as sent. */
export interface ResolvedRequest {
  method: HttpMethod;
  url: string;
  headers: Record<string, string>;
  bodyPreview?: string;
  /** The body by kind, for code snippets (multipart stays fields + file paths). */
  body?: ResolvedBody;
}

export type ResolvedBody =
  | { type: 'text'; text: string }
  | { type: 'form'; fields: Record<string, string> }
  | { type: 'multipart'; fields: Record<string, string>; files: Record<string, string> };

export interface AssertionResult {
  assertion: Assertion;
  passed: boolean;
  actual: unknown;
  message: string;
}

export interface RequestResult {
  path?: string;
  name: string;
  request: ResolvedRequest;
  response?: HttpResponse;
  error?: string;
  assertions: AssertionResult[];
  extracted: Record<string, unknown>;
  /** {{vars}} that could not be resolved */
  unresolved: string[];
  passed: boolean;
  /** Set by the app: identifies this response (for saving its body or an example). */
  responseId?: string;
  /** Set by the app: when the response arrived (ISO time). */
  receivedAt?: string;
  /** console.log output and errors from the request's scripts, in run order. */
  logs?: ScriptLog[];
  /** 0-based iteration of a run with several iterations (data rows). Missing in a single-iteration run. */
  iteration?: number;
  /** How many times the request was sent, when it was retried (2 or more). */
  attempts?: number;
  /**
   * Values to mask that are not declared secrets (OAuth2 access tokens).
   * Non-enumerable: never serialized, read in-process only.
   */
  readonly extraSecrets?: string[];
}

export interface RunSummary {
  collection: string;
  environment?: string;
  startedAt: string;
  durationMs: number;
  /** Number of iterations, when more than one ran (data rows or --iterations). */
  iterations?: number;
  /** Name of the data file of a data-driven run. */
  dataFile?: string;
  results: RequestResult[];
  totals: {
    requests: number;
    failedRequests: number;
    assertions: number;
    failedAssertions: number;
  };
  passed: boolean;
}

/**
 * A run as shared with a workspace (M12 team runs): what the runner shows,
 * without bodies or headers. Built from already-masked results by
 * `toSharedRun`, so no secret leaves the machine.
 */
export interface SharedRunResult {
  name: string;
  path?: string;
  method: HttpMethod;
  /** The URL as sent, masked. */
  url: string;
  status?: number;
  timeMs?: number;
  passed: boolean;
  error?: string;
  /** Messages of the failed assertions. */
  failures: string[];
  iteration?: number;
  attempts?: number;
}

export interface SharedRun {
  collection: string;
  environment?: string;
  /** Folder path when only a folder ran. */
  folder?: string;
  startedAt: string;
  durationMs: number;
  iterations?: number;
  dataFile?: string;
  totals: RunSummary['totals'];
  passed: boolean;
  /** The run was stopped before the end. */
  stopped?: boolean;
  /** Where it ran. */
  source: 'app' | 'cli';
  results: SharedRunResult[];
}

/** A stored team run, as listed (results only in the detail). */
export interface TeamRun {
  id: string;
  by: { id: string; name: string };
  createdAt: string;
  run: SharedRun;
}

/** M9: the load error of a collection file that still has git's conflict markers. */
export const CONFLICT_MESSAGE =
  'Merge conflict: this file still has the <<<<<<< ======= >>>>>>> lines git added. Open it in your editor, keep the right lines, delete the markers and save.';

/** M9: a file of the collection as git sees it. */
export type GitFileState = 'modified' | 'new' | 'deleted' | 'renamed' | 'conflict';

export interface GitFile {
  /** Relative to the collection root, with "/". */
  path: string;
  state: GitFileState;
  /** Renamed: where it was. */
  from?: string;
  /** In the index (git add) already. */
  staged: boolean;
}

/** M9: the collection's git state. `repo: false` when it isn't in a repository or git is missing. */
export type GitStatus =
  | { repo: false; reason: 'not-a-repo' | 'git-missing' | 'error'; message?: string }
  | {
      repo: true;
      /** Undefined on a detached HEAD. */
      branch?: string;
      upstream?: string;
      ahead: number;
      behind: number;
      /** Changed, new, deleted, renamed and conflicted files of this collection (not .apitest/). */
      files: GitFile[];
      /** The repository's .git folder (absolute), to notice commits, checkouts and pulls. */
      gitDir: string;
    };

/** M9 commit check: something local that would be (or is) shared. Never carries the secret value. */
export interface SharedCheckProblem {
  kind: 'local-tracked' | 'local-not-ignored' | 'secret-in-file' | 'secret-in-shared-variable' | 'conflict';
  /** The file, relative to the collection root. */
  path: string;
  message: string;
}

export interface SharedCheck {
  ok: boolean;
  /** How many files were checked. */
  files: number;
  problems: SharedCheckProblem[];
}

/** Built-in {{$...}} variables, for the docs and the app's autocomplete. */
export const DYNAMIC_VARIABLES: { name: string; description: string }[] = [
  { name: '$uuid', description: 'A random UUID (also $guid)' },
  { name: '$timestamp', description: 'Unix time in seconds' },
  { name: '$timestampMs', description: 'Unix time in milliseconds' },
  { name: '$isoTimestamp', description: 'Current time, ISO 8601' },
  { name: '$date:YYYY-MM-DD', description: 'Today, in the format after the colon (YYYY MM DD HH mm ss)' },
  { name: '$randomInt', description: 'A random integer from 0 to 999' },
  { name: '$randomString', description: '12 random letters and digits' },
  { name: '$randomEmail', description: 'A random @example.com address' },
  { name: '$env.NAME', description: 'An OS environment variable (useful for CI secrets)' },
];

/** What an apitest bundle (.apitest.json) contains. */
export interface BundleSummary {
  name: string;
  requests: number;
  folders: number;
  examples: number;
  environments: string[];
}

/** Languages for "Code snippets" (snippets.ts). Kept here so the app's UI can list them. */
export const SNIPPET_LANGUAGES = [
  { id: 'curl', label: 'cURL' },
  { id: 'js-fetch', label: 'JavaScript (fetch)' },
  { id: 'python-requests', label: 'Python (requests)' },
  { id: 'csharp-httpclient', label: 'C# (HttpClient)' },
  { id: 'go-nethttp', label: 'Go (net/http)' },
] as const;

export type SnippetLanguage = (typeof SNIPPET_LANGUAGES)[number]['id'];

/** A cookie as the app's cookie viewer shows and edits it (cookies.ts). */
export interface CookieInfo {
  domain: string;
  path: string;
  name: string;
  value: string;
  /** ISO time; missing = a session cookie. */
  expires?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  /** Set without a Domain attribute: sent only to that exact host. */
  hostOnly?: boolean;
}
