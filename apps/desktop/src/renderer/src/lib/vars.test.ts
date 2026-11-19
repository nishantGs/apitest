import { describe, expect, it } from 'vitest';
import type { Collection } from '@apitest/core';
import { buildVarLookup } from './vars';

const collection = {
  id: 'c',
  name: 'C',
  root: '/c',
  formatVersion: 1,
  variables: [
    { key: 'level', value: 'collection' },
    { key: 'onlyCollection', value: 'c' },
  ],
  environments: [{ id: 'e', name: 'dev', variables: [{ key: 'who', value: 'env' }] }],
  local: { environments: {}, collection: {}, folders: { inner: { secretThing: 'local-secret' } } },
  errors: [],
  items: [
    {
      kind: 'folder',
      id: 'outer',
      name: 'Outer',
      path: 'outer',
      variables: [
        { key: 'level', value: 'outer' },
        { key: 'who', value: 'outer' },
      ],
      items: [
        {
          kind: 'folder',
          id: 'inner',
          name: 'Inner',
          path: 'outer/inner',
          variables: [
            { key: 'level', value: 'inner' },
            { key: 'secretThing', secret: true },
          ],
          items: [],
        },
      ],
    },
  ],
} as unknown as Collection;

describe('variable lookup with folders', () => {
  it('ranks environment > inner folder > outer folder > collection, and says where a value comes from', () => {
    const v = buildVarLookup({ collection, envId: 'e', globals: [], session: {}, path: 'outer/inner/01-x.yaml' });
    expect(v.get('level')).toMatchObject({ value: 'inner', source: 'folder Inner' });
    expect(v.get('who')).toMatchObject({ value: 'env', source: 'environment' });
    expect(v.get('secretThing')).toMatchObject({ value: 'local-secret', source: 'folder Inner (local)', secret: true });
    expect(v.get('onlyCollection')?.source).toBe('collection');
  });

  it('a folder page sees its own variables; requests outside the folder do not', () => {
    expect(buildVarLookup({ collection, globals: [], session: {}, path: 'outer' }).get('level')?.source).toBe('folder Outer');
    expect(buildVarLookup({ collection, globals: [], session: {}, path: '01-root.yaml' }).get('level')?.source).toBe('collection');
    expect(buildVarLookup({ collection, globals: [], session: {} }).get('level')?.source).toBe('collection');
  });
});
