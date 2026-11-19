import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { loadCollection } from '../src/collection.js';
import { FileStore } from '../src/store/file-store.js';
import { buildScope, runCollection, secretValues } from '../src/runner.js';
import { exportBundle } from '../src/bundle.js';
import type { FolderItem } from '../src/types.js';

let server: Server;
let base: string;
const dirs: string[] = [];

beforeAll(async () => {
  server = createDemoServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** A collection with nested folders that each define `level` and `who`. */
async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'apitest-folders-'));
  dirs.push(root);
  const w = async (rel: string, text: string) => {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text.trimStart());
  };
  await w(
    'collection.yaml',
    `
formatVersion: 1
name: Folders
description: Folder variables and scripts
variables:
  - { key: baseUrl, value: "${base}" }
  - { key: level, value: collection }
  - { key: who, value: collection }
  - { key: onlyCollection, value: c }
`,
  );
  await w('environments/dev.yaml', `name: dev\nvariables:\n  - { key: who, value: environment }\n`);
  await w(
    'outer/folder.yaml',
    `
name: Outer
description: The outer folder
variables:
  - { key: level, value: outer }
  - { key: onlyOuter, value: o }
`,
  );
  await w('outer/inner/folder.yaml', `name: Inner\nvariables:\n  - { key: level, value: inner }\n`);
  await w(
    'outer/inner/01-echo.yaml',
    `
name: Echo
method: GET
url: "{{baseUrl}}/echo"
params: { level: "{{level}}", who: "{{who}}", o: "{{onlyOuter}}", c: "{{onlyCollection}}" }
assert:
  - jsonpath: $.query.level
    equals: inner
`,
  );
  await w('outer/02-echo.yaml', `name: Outer echo\nmethod: GET\nurl: "{{baseUrl}}/echo"\nparams: { level: "{{level}}" }\n`);
  await w('03-root.yaml', `name: Root echo\nmethod: GET\nurl: "{{baseUrl}}/echo"\nparams: { level: "{{level}}" }\n`);
  return root;
}

const folder = (items: unknown[], p: string) => (items as FolderItem[]).find((f) => f.kind === 'folder' && f.path === p)!;

describe('folder variables', () => {
  it('load from folder.yaml with a description', async () => {
    const col = await loadCollection(await fixture());
    const outer = folder(col.items, 'outer');
    expect(outer.description).toBe('The outer folder');
    expect(outer.variables).toEqual([
      { key: 'level', value: 'outer' },
      { key: 'onlyOuter', value: 'o' },
    ]);
    expect(col.description).toBe('Folder variables and scripts');
  });

  it('rank: environment > inner folder > outer folder > collection > globals', async () => {
    const col = await loadCollection(await fixture());
    const env = col.environments[0];
    const scope = buildScope({ collection: col, environment: env, path: 'outer/inner/01-echo.yaml', globals: { level: 'global', g: 'g' } });
    expect(scope.get('level')).toBe('inner');
    expect(scope.source('level')).toBe('folder Inner');
    expect(scope.get('onlyOuter')).toBe('o');
    expect(scope.get('who')).toBe('environment');
    expect(scope.get('onlyCollection')).toBe('c');
    expect(scope.get('g')).toBe('g');
    // Outside the folder, its variables don't apply.
    expect(buildScope({ collection: col, path: '03-root.yaml' }).get('level')).toBe('collection');
  });

  it('a run gives each request the variables of its own folders', async () => {
    const col = await loadCollection(await fixture());
    const summary = await runCollection(col, { environment: 'dev' });
    const q = (name: string) => summary.results.find((r) => r.name === name)!.response!.json as { query: Record<string, string> };
    expect(q('Echo').query).toEqual({ level: 'inner', who: 'environment', o: 'o', c: 'c' });
    expect(q('Outer echo').query.level).toBe('outer');
    expect(q('Root echo').query.level).toBe('collection');
    expect(summary.passed).toBe(true);
  });

  it('keep secret values and local values out of folder.yaml', async () => {
    const root = await fixture();
    const store = new FileStore();
    const col = await store.open(root);
    const outer = folder(col.items, 'outer');
    await store.saveFolder({
      ...outer,
      variables: [...(outer.variables ?? []), { key: 'folderToken', value: 's3cr3t-folder', secret: true }],
    });
    const text = await readFile(path.join(root, 'outer', 'folder.yaml'), 'utf8');
    expect(text).not.toContain('s3cr3t-folder');
    expect(YAML.parse(text).variables).toContainEqual({ key: 'folderToken', secret: true });
    const local = await store.getLocalState();
    expect(local.folders?.[outer.id]).toEqual({ folderToken: 's3cr3t-folder' });

    // A local value beats the shared one, and secrets are masked in output.
    await store.setLocalState({ folders: { [outer.id]: { level: 'mine' } } });
    const again = await store.reload();
    expect(buildScope({ collection: again, path: 'outer/02-echo.yaml' }).get('level')).toBe('mine');
    expect(buildScope({ collection: again, path: 'outer/02-echo.yaml' }).get('folderToken')).toBe('s3cr3t-folder');
    expect(secretValues(undefined, again)).toContain('s3cr3t-folder');

    // Deleting the folder drops its local values too.
    const deleted: string[] = [];
    const trashStore = new FileStore({ trash: async (p) => void deleted.push(p) });
    await trashStore.open(root);
    await trashStore.deleteItem(outer.id);
    expect((await trashStore.getLocalState()).folders?.[outer.id]).toBeUndefined();
    await store.close();
    await trashStore.close();
  });
});

describe('at.globals', () => {
  it('reads globals, and what a script sets is seen by later requests in the run', async () => {
    const root = await fixture();
    await writeFile(
      path.join(root, '00-set-global.yaml'),
      `name: Set global\nmethod: GET\nurl: "{{baseUrl}}/echo"\nscripts:\n  post: |\n    at.globals.set('fromScript', at.globals.get('existing') + '-2');\n`,
    );
    await writeFile(path.join(root, '04-use-global.yaml'), `name: Use global\nmethod: GET\nurl: "{{baseUrl}}/echo"\nparams: { g: "{{fromScript}}" }\n`);
    const col = await loadCollection(root);
    const sets: [string, string, string][] = [];
    const summary = await runCollection(col, {
      globals: { existing: 'one' },
      onVariableSet: (target, key, value) => void sets.push([target, key, value]),
    });
    expect(sets).toEqual([['globals', 'fromScript', 'one-2']]);
    const use = summary.results.find((r) => r.name === 'Use global')!;
    expect((use.response!.json as { query: Record<string, string> }).query.g).toBe('one-2');
  });
});

describe('bundle export', () => {
  it('keeps collection and folder scripts, variables and descriptions, includes script files, and no secret values', async () => {
    const root = await fixture();
    await mkdir(path.join(root, 'scripts'));
    await writeFile(path.join(root, 'scripts', 'sign.js'), "at.request.headers['X-Signed'] = '1';\n");
    const colFile = path.join(root, 'collection.yaml');
    await writeFile(colFile, (await readFile(colFile, 'utf8')) + 'scripts:\n  pre: { file: scripts/sign.js }\n');
    // A secret value typed into folder.yaml by hand must not leave in the bundle.
    const inner = path.join(root, 'outer', 'inner', 'folder.yaml');
    await writeFile(inner, (await readFile(inner, 'utf8')) + '  - { key: handTyped, value: leaked-secret, secret: true }\nscripts:\n  post: "console.log(1)"\n');

    const { bundle } = await exportBundle(await loadCollection(root));
    const text = JSON.stringify(bundle);
    expect(text).not.toContain('leaked-secret');
    const col = YAML.parse(bundle.files['collection.yaml'] as string);
    expect(col.scripts).toEqual({ pre: { file: 'scripts/sign.js' } });
    expect(col.description).toBe('Folder variables and scripts');
    expect(bundle.files['scripts/sign.js']).toBeDefined();
    const innerOut = YAML.parse(bundle.files['outer/inner/folder.yaml'] as string);
    expect(innerOut.scripts).toEqual({ post: 'console.log(1)' });
    expect(innerOut.variables).toContainEqual({ key: 'handTyped', secret: true });
    expect(existsSync(path.join(root, '.apitest'))).toBe(false);
  });
});
