import { existsSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { uuidv7 } from './ids.js';
import { FileStore } from './store/file-store.js';
import type { RequestDef } from './types.js';

/**
 * The sample collection for first-run onboarding (the app's "Try the sample
 * collection" and `apitest init --sample`). It calls https://httpbin.org, a
 * public echo service, and shows one of each: params and assertions, a JSON
 * body with an extract, folder auth with a secret variable, and scripts.
 */
export const SAMPLE_COLLECTION_NAME = 'Sample API';

const DESCRIPTION = `A tour of apitest, using the public echo service httpbin.org.

1. Pick the **httpbin** environment at the top.
2. Open a request and send it with **Ctrl+Enter**. Its checks are on the **Tests** tab.
3. Change something and save with **Ctrl+S**: the request is a YAML file in this folder.
4. Open **Runner** and run the whole collection.

Every file here is plain YAML you can commit to git. The token in the httpbin environment is a secret: its value lives only on this machine (.apitest/local.yaml).`;

const REQUESTS: { path: string; def: RequestDef }[] = [
  {
    path: '01-get-with-params.yaml',
    def: {
      name: 'Get with params',
      method: 'GET',
      url: '{{baseUrl}}/get',
      params: { hello: 'world', page: '1' },
      assert: [
        { target: 'status', op: 'equals', expected: 200 },
        { target: 'jsonpath', path: '$.args.hello', op: 'equals', expected: 'world' },
        { target: 'responseTime', op: 'lt', expected: 5000 },
      ],
    },
  },
  {
    path: '02-post-json.yaml',
    def: {
      name: 'Post JSON',
      method: 'POST',
      url: '{{baseUrl}}/post',
      body: { type: 'json', content: { name: '{{userName}}', requestId: '{{$uuid}}' } },
      assert: [
        { target: 'status', op: 'equals', expected: 200 },
        { target: 'jsonpath', path: '$.json.name', op: 'equals', expected: '{{userName}}' },
        { target: 'header', path: 'content-type', op: 'contains', expected: 'application/json' },
      ],
      // The next requests can use {{sentId}}.
      extract: { sentId: '$.json.requestId' },
    },
  },
  {
    path: '03-scripts.yaml',
    def: {
      name: 'Scripts',
      method: 'GET',
      url: '{{baseUrl}}/headers',
      scripts: {
        pre: "// Runs before the request is sent.\nat.request.headers['X-Request-Id'] = at.variables.get('sentId') || at.uuid();\n",
        post: "// Runs after the response arrives. Each at.test is one check.\nat.test('the server saw our header', () => {\n  at.expect(at.response.json().headers).toHaveProperty('X-Request-Id');\n});\nconsole.log('Request id:', at.response.json().headers['X-Request-Id']);\n",
      },
    },
  },
  {
    path: 'auth/01-bearer-token.yaml',
    def: {
      name: 'Bearer token',
      method: 'GET',
      url: '{{baseUrl}}/bearer',
      assert: [
        { target: 'status', op: 'equals', expected: 200 },
        { target: 'jsonpath', path: '$.authenticated', op: 'equals', expected: true },
      ],
    },
  },
];

/** Writes the sample collection into `dir`, which must be new or empty. */
export async function writeSampleCollection(dir: string): Promise<string> {
  const root = path.resolve(dir);
  if (existsSync(root) && (await readdir(root)).length > 0) throw new Error(`Folder is not empty: ${root}`);
  await mkdir(root, { recursive: true });
  const store = new FileStore();
  await store.open(root);
  await store.saveCollectionMeta({
    id: uuidv7(),
    name: SAMPLE_COLLECTION_NAME,
    description: DESCRIPTION,
    variables: [{ key: 'userName', value: 'Ada', description: 'Sent by "Post JSON"' }],
  });
  await store.saveEnvironment({
    name: 'httpbin',
    variables: [
      { key: 'baseUrl', value: 'https://httpbin.org' },
      // A secret: saveEnvironment keeps its value in .apitest/local.yaml, never in the shared file.
      { key: 'apiToken', value: 'sample-token-123', secret: true, description: 'Any value works with httpbin' },
    ],
  });
  await store.saveFolder({
    kind: 'folder',
    id: uuidv7(),
    name: 'Auth',
    path: 'auth',
    description: 'Every request in this folder sends the bearer token {{apiToken}} (set on this folder, Auth tab).',
    auth: { type: 'bearer', token: '{{apiToken}}' },
    items: [],
  });
  for (const r of REQUESTS) await store.saveRequest({ kind: 'request', path: r.path, request: { id: uuidv7(), ...r.def } });
  return root;
}
