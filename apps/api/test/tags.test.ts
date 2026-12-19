import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetDetail, CombineTagResult, ImportResult, ProjectDetail } from '@studio/shared';
import { makeApp, multipart, png } from './helpers.js';

let app: FastifyInstance;
beforeEach(async () => {
  app = await makeApp();
});
afterEach(async () => app.close());

async function importImage(fields: Record<string, string>, seed: number, name = 'kai.png') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/library/import',
    ...multipart(fields, { name, type: 'image/png', data: png(seed) }),
  });
  expect(res.statusCode).toBeLessThan(300);
  return ImportResult.parse(res.json()).asset;
}

describe('tags', () => {
  it('tags imports and combines them into one character', async () => {
    const p = ProjectDetail.parse(
      (await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'C' } })).json(),
    );
    const front = await importImage({ kind: 'character', tags: 'Kai' }, 1, 'kai-front.png');
    const side = await importImage({ kind: 'character', tags: 'kai, extra' }, 2, 'kai-side.png');
    const face = await importImage({ kind: 'prop' }, 3, 'kai-face.png');
    expect(front.tags).toEqual(['kai']);
    expect(side.tags).toEqual(['kai', 'extra']);

    // Tag one later from its panel.
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/library/prop/${face.id}`,
      payload: { tags: ['KAI'] },
    });
    expect(AssetDetail.parse(patched.json()).tags).toEqual(['kai']);

    const tags = (await app.inject({ method: 'GET', url: '/api/library/tags' })).json();
    expect(tags).toEqual([
      { tag: 'extra', count: 1 },
      { tag: 'kai', count: 3 },
    ]);

    const res = await app.inject({
      method: 'POST',
      url: '/api/library/combine',
      payload: { tag: 'kai', name: 'Kai', main_id: side.id, project_id: p.project.id },
    });
    expect(res.statusCode).toBe(201);
    const r = CombineTagResult.parse(res.json());
    expect(r.combined).toBe(3);
    expect(r.removed).toBe(3);
    expect(r.asset.kind).toBe('character');
    expect(r.asset.name).toBe('Kai');
    expect(r.asset.latest.filename).toBe('kai-side.png');
    expect(r.asset.latest.views.map((v) => v.name)).toEqual(['kai-front', 'kai-face']);

    const lib = (await app.inject({ method: 'GET', url: '/api/library' })).json();
    expect(lib.map((a: { name: string }) => a.name)).toEqual(['Kai']);
    const d = ProjectDetail.parse(
      (await app.inject({ method: 'GET', url: `/api/projects/${p.project.id}` })).json(),
    );
    expect(d.assets.map((a) => a.name)).toEqual(['Kai']);

    const none = await app.inject({
      method: 'POST',
      url: '/api/library/combine',
      payload: { tag: 'nobody' },
    });
    expect(none.statusCode).toBe(400);
  });
});
