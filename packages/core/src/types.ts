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
  | { type: 'apikey'; key: string; value: string; in?: 'header' | 'query' };

export type AssertionTarget = 'status' | 'responseTime' | 'header' | 'jsonpath' | 'body';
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
}

/** A request as it lives on disk inside a collection. */
export interface RequestItem {
  kind: 'request';
  /** Path relative to the collection root, e.g. "users/create-user.yaml" */
  path: string;
  request: RequestDef;
}

export interface FolderItem {
  kind: 'folder';
  name: string;
  path: string;
  items: CollectionItem[];
}

export type CollectionItem = RequestItem | FolderItem;

export interface Environment {
  name: string;
  variables: Record<string, string>;
  /** Variable names whose values should be masked in output. */
  secrets?: string[];
}

export interface Collection {
  name: string;
  /** Absolute path to the collection folder. */
  root: string;
  variables: Record<string, string>;
  auth?: Auth;
  items: CollectionItem[];
  environments: Environment[];
  /** Files that could not be loaded. */
  errors: { path: string; message: string }[];
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  /** Parsed JSON body, if the body is valid JSON. */
  json?: unknown;
  sizeBytes: number;
  timeMs: number;
}

/** The request after variables are substituted, exactly as sent. */
export interface ResolvedRequest {
  method: HttpMethod;
  url: string;
  headers: Record<string, string>;
  bodyPreview?: string;
}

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
}

export interface RunSummary {
  collection: string;
  environment?: string;
  startedAt: string;
  durationMs: number;
  results: RequestResult[];
  totals: {
    requests: number;
    failedRequests: number;
    assertions: number;
    failedAssertions: number;
  };
  passed: boolean;
}
