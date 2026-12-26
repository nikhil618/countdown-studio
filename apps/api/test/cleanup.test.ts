import { existsSync } from 'node:fs';
import { utimes } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Cleanup, CleanupResult } from '@studio/shared';
import { assetBuilds, assets, exports, jobs } from '../src/db/schema.js';
import { ensureBlob } from '../src/store/library.js';
import { filmApp } from './film-helpers.js';

type Studio = Awaited<ReturnType<typeof filmApp>>;
const look = async (s: Studio, days = 0) =>
  (await s.inject('GET', `/cleanup?older_than_days=${days}`)).json() as Cleanup;
const clean = async (s: Studio, piles = ['takes', 'pictures', 'leftovers'], days = 0) => {
  const r = await s.inject('POST', '/cleanup', { older_than_days: days, piles });
  expect(r.statusCode).toBe(200);
  return r.json() as CleanupResult;
};
const job = (s: Studio, id: string) => s.db.select().from(jobs).where(eq(jobs.id, id)).get();
const fileOf = (s: Studio, id: string) => s.blobs.pathOf(job(s, id)!.outputs[0]!.sha256);
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);

describe('clean up', () => {
  it('deletes takes outside the cut with their files, and keeps the newest of a shot without one', async () => {
    const s = await filmApp(['One', 'Two']);
    const [a1, a2, b1, b2] = [
      await s.take(0, Buffer.from('a1')),
      await s.take(0, Buffer.from('a2')),
      await s.take(1, Buffer.from('b1')),
      await s.take(1, Buffer.from('b2')),
    ];
    await s.inject('PUT', `/shots/${s.shots[0]!.id}/cut`, { job_id: a1 });
    // A film exported before doesn't need its clips any more.
    s.db
      .insert(exports)
      .values({
        ...{ id: 'e', projectId: s.project.id, name: 'f', frameShape: '16:9', createdAt: 't' },
        ...{ status: 'done', pieces: [{ sha256: job(s, a2)!.outputs[0]!.sha256 } as never] },
      })
      .run();
    const files = Object.fromEntries([a1, a2, b1, b2].map((id) => [id, fileOf(s, id)]));

    expect(await look(s)).toMatchObject({ total_bytes: 8, takes: { count: 2, bytes: 4 } });
    expect(await clean(s)).toEqual({ takes: 2, pictures: 0, files: 2, freed_bytes: 4 });
    expect([a1, a2, b1, b2].map((id) => !!job(s, id))).toEqual([true, false, false, true]);
    expect([a1, a2, b1, b2].map((id) => existsSync(files[id]!))).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect((await look(s)).takes.count).toBe(0);
    await s.app.close();
  });

  it('keeps takes that are too new, joined onto, or share a file with one being kept', async () => {
    const s = await filmApp(['One', 'Two']);
    const from = await s.take(0, Buffer.from('from'));
    const twin = await s.take(0, Buffer.from('same'));
    const cut = await s.take(0, Buffer.from('same'));
    const next = await s.take(1, Buffer.from('next'));
    const file = job(s, from)!.outputs[0]!;
    s.db
      .update(jobs)
      .set({
        inputs: {
          pictures: [],
          audios: [],
          joins: { after: { job_id: from, shot_id: 'x', file, drop: 0, sound: 0 } },
        },
      })
      .where(eq(jobs.id, next))
      .run();
    s.db
      .update(jobs)
      .set({ finishedAt: ago(2).toISOString() })
      .where(eq(jobs.id, twin))
      .run();
    expect((await look(s, 1)).takes.count).toBe(0);
    const shared = fileOf(s, twin);
    expect(await clean(s)).toMatchObject({ takes: 1, files: 0, freed_bytes: 0 });
    expect(job(s, twin)).toBeUndefined();
    expect(existsSync(shared)).toBe(true);
    expect([from, cut, next].every((id) => job(s, id))).toBe(true);
    await s.app.close();
  });

  it('deletes unpicked options of saved builds only', async () => {
    const s = await filmApp(['One']);
    const picture = async (id: string) => {
      const { sha256 } = await s.blobs.put(Readable.from([Buffer.from(id)]));
      const file = { sha256, bytes: id.length, mime: 'image/png', filename: 'p.png' };
      ensureBlob(s.db, file);
      s.db
        .insert(jobs)
        .values({
          ...{ id, kind: 'asset_look', workflowId: 'wf', status: 'succeeded', seed: 1 },
          ...{ width: 1, height: 1, prompt: 'x', createdAt: ago(1).toISOString() },
          ...{ inputs: { pictures: [], audios: [] }, outputs: [file] },
        })
        .run();
    };
    for (const id of ['s1', 's2', 'o1', 'o2']) await picture(id);
    s.db
      .insert(assets)
      .values({ id: 'ast', kind: 'prop', name: 'Bag', createdAt: 't', updatedAt: 't' })
      .run();
    const build = (id: string, ids: string[], saved: string | null) => ({
      ...{ id, kind: 'prop', messages: [], log: [], views: [], savedAssetId: saved },
      ...{ rounds: [{ note: '', prompt: '', job_ids: ids }], createdAt: 't', updatedAt: 't' },
      look: { job_id: ids[0]!, prompt: '' },
    });
    s.db
      .insert(assetBuilds)
      .values([build('saved', ['s1', 's2'], 'ast'), build('open', ['o1', 'o2'], null)])
      .run();
    expect(await clean(s)).toMatchObject({ pictures: 1, files: 1 });
    expect(['s1', 's2', 'o1', 'o2'].map((id) => !!job(s, id))).toEqual([true, false, true, true]);
    const b = (await s.inject('GET', '/asset-builds/saved')).json() as {
      rounds: { options: { job_id: string }[] }[];
    };
    expect(b.rounds[0]!.options.map((o) => o.job_id)).toEqual(['s1']);
    await s.app.close();
  });

  it('deletes files nothing uses once they have been left alone, and only the piles asked for', async () => {
    const s = await filmApp(['One']);
    const kept = await s.take(0, Buffer.from('kept'));
    const put = (t: string) => s.blobs.put(Readable.from([Buffer.from(t)]));
    const old = s.blobs.pathOf((await put('old')).sha256);
    const fresh = s.blobs.pathOf((await put('fresh')).sha256);
    const again = s.blobs.pathOf((await put('again')).sha256);
    for (const f of [old, again, fileOf(s, kept)]) await utimes(f, ago(48), ago(48));
    await put('again');
    expect((await look(s)).leftovers).toEqual({ count: 1, bytes: 3 });
    await clean(s, ['takes']);
    expect(existsSync(old)).toBe(true);
    expect(await clean(s, ['leftovers'])).toMatchObject({ files: 1, freed_bytes: 3 });
    expect([old, fresh, again, fileOf(s, kept)].map((f) => existsSync(f))).toEqual([
      false,
      true,
      true,
      true,
    ]);
    await s.app.close();
  });
});
