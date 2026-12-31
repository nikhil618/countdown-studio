import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Job, ProjectDetail, QueueCounts, Shot } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { assetVersions } from '../src/db/schema.js';
import { BlobStore } from '../src/lib/blobs.js';
import { ensureBlob, importAsset } from '../src/store/library.js';
import { SAMPLE_GRAPH } from './fake-comfy.js';
import { makeApp, writePrompt } from './helpers.js';

let app: FastifyInstance;
afterEach(async () => app?.close());

const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({
    method: method as 'GET',
    url: `/api${url}`,
    payload: payload as object,
  });
  return { status: r.statusCode, body: r.json() };
};

async function setup(shots = 1, holdSettleMs = 0) {
  const builtins = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  await writeFile(
    path.join(builtins, 'v.json'),
    JSON.stringify({ name: 'Text to video', purpose: 'shot_video', graph: SAMPLE_GRAPH }),
  );
  const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  const db = openDb(path.join(data, 'studio.db'));
  app = await makeApp(
    { BUILTIN_WORKFLOWS_DIR: builtins, DATA_DIR: data },
    { db, dispatcher: { autostart: false, holdsMs: 0, holdSettleMs } },
  );
  const pid = ProjectDetail.parse((await call('POST', '/projects', { name: 'S1' })).body).project
    .id;
  const made = (
    await call('POST', `/projects/${pid}/shots`, {
      request_id: 'r1',
      shots: Array.from({ length: shots }, (_, i) => ({
        ...{ part: 'Sewer', title: `Run ${i}`, description: 'He runs.', duration_s: 5 },
      })),
    })
  ).body.shots as Shot[];
  const blobs = new BlobStore(path.join(data, 'blobs'));
  /** Saves a finished asset in the library only, with another picture beside its usual one. */
  const save = async (kind: 'character' | 'scene' | 'prop', name: string, view?: string) => {
    const { sha256 } = await blobs.put(Readable.from([Buffer.from(name)]));
    const file = { mime: 'image/png', filename: `${name}.png`, sha256, bytes: 1 };
    ensureBlob(db, file);
    const { asset } = importAsset(db, { kind, name, notes: '', file });
    if (view)
      db.update(assetVersions)
        .set({ views: [{ name: view, sha256, sheet: true, added: true }] })
        .where(eq(assetVersions.assetId, asset.id))
        .run();
    return asset.id;
  };
  const tick = async () => {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  };
  const shotJobs = async (id: string) =>
    ((await call('GET', `/jobs?shot_id=${id}`)).body as unknown[]).map((j) => Job.parse(j));
  const film = async () => ProjectDetail.parse((await call('GET', `/projects/${pid}`)).body);
  return { pid, ids: made.map((s) => s.id), save, tick, shotJobs, film };
}

const NEEDS = [
  { kind: 'character', name: 'Kai Mercer', picture: 'Trial gear' },
  { kind: 'scene', name: 'Boss Cave' },
];

describe('shots on hold', () => {
  it('waits for its pictures, puts them on the shot in order, then joins the queue', async () => {
    const s = await setup();
    const id = s.ids[0]!;
    await writePrompt(app, id, '<Subject 1> runs.');
    const held = await call('POST', `/shots/${id}/hold`, { needs: NEEDS, seed: 7 });
    expect(held.status).toBe(202);
    expect(Job.parse(held.body)).toMatchObject({
      status: 'held',
      waiting_reason: 'Waiting for Kai Mercer, Trial gear and Boss Cave in the Library.',
    });
    expect(QueueCounts.parse((await call('GET', '/queue/counts')).body)).toMatchObject({
      held: 1,
      waiting: 0,
    });

    // Kai is there, but without the view the shot uses.
    await s.save('scene', 'Boss cave');
    await s.save('character', 'Kai Mercer');
    await s.tick();
    expect((await s.shotJobs(id))[0]!.waiting_reason).toBe(
      'Waiting for Kai Mercer, Trial gear in the Library.',
    );
    expect(Shot.parse((await call('GET', `/shots/${id}`)).body).refs).toEqual([]);

    await s.save('character', 'Kai Mercer', 'Trial gear');
    const now = await call('POST', `/jobs/${held.body.id}/release`);
    expect(now.status, JSON.stringify(now.body)).toBe(200);
    const list = await s.shotJobs(id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'queued', seed: 7 });
    const film = await s.film();
    expect(film.shots[0]!.refs.map((r) => [r.name, r.picture ?? ''])).toEqual([
      ['Kai Mercer', 'Trial gear'],
      ['Boss cave', ''],
    ]);
    expect(film.shots[0]!.status).toBe('queued');
  });

  it('stays on hold while the shot fails the checks, and goes by itself once it passes', async () => {
    const s = await setup(5);
    for (const id of s.ids) await call('POST', `/shots/${id}/hold`);
    const id = s.ids[4]!;
    expect((await s.shotJobs(id))[0]).toMatchObject({
      status: 'held',
      waiting_reason: 'No H3 prompt is written yet. Write it before rendering.',
    });
    const [job] = await s.shotJobs(id);
    expect((await call('POST', `/jobs/${job!.id}/release`)).body.detail.message).toMatch(
      /No H3 prompt/,
    );
    await writePrompt(app, id, 'A boy runs.');
    // A few are checked each round, so the last one gets its turn too.
    await s.tick();
    await s.tick();
    expect(await s.shotJobs(id)).toMatchObject([{ status: 'queued' }]);
    expect(await s.shotJobs(s.ids[0]!)).toMatchObject([{ status: 'held' }]);
    expect((await call('POST', `/shots/${id}/hold`)).status).toBe(409);
  });

  it('gives way to a render sent another way, and can be dropped', async () => {
    const s = await setup(2);
    const [a, b] = s.ids as [string, string];
    await call('POST', `/shots/${a}/hold`, { needs: NEEDS });
    // Asking again changes the one there is.
    await call('POST', `/shots/${a}/hold`, { needs: NEEDS.slice(1) });
    expect(await s.shotJobs(a)).toMatchObject([
      { status: 'held', waiting_reason: 'Waiting for Boss Cave in the Library.' },
    ]);
    await writePrompt(app, a, 'A boy runs.');
    expect((await call('POST', `/shots/${a}/submit`)).status).toBe(202);
    expect(await s.shotJobs(a)).toMatchObject([{ status: 'queued' }]);

    const held = (await call('POST', `/shots/${b}/hold`)).body as Job;
    expect((await call('POST', `/jobs/${held.id}/cancel`)).body.status).toBe('canceled');
  });

  it('keeps a waiting render back by hand until it is released', async () => {
    const s = await setup();
    const id = s.ids[0]!;
    await writePrompt(app, id, 'A boy runs.');
    const job = (await call('POST', `/shots/${id}/submit`)).body as Job;
    expect((await call('POST', `/jobs/${job.id}/hold`)).body).toMatchObject({
      status: 'held',
      held_by_hand: true,
      waiting_reason: 'On hold until you release it.',
    });
    await s.tick();
    expect((await s.shotJobs(id))[0]!.status).toBe('held');
    expect((await s.film()).shots[0]!.status).not.toBe('queued');
    expect((await call('POST', `/jobs/${job.id}/release`)).body).toMatchObject({
      id: job.id,
      status: 'queued',
    });
    expect((await call('POST', `/jobs/${job.id}/release`)).status).toBe(409);
  });

  it('waits with the other shots when they go together, until all their pictures are in', async () => {
    const s = await setup(3, 1500);
    const [a, b, c] = s.ids as [string, string, string];
    for (const id of s.ids) await writePrompt(app, id, '<Subject 1> runs.');
    await s.save('scene', 'Boss Cave');
    const cave = [{ kind: 'scene', name: 'Boss Cave' }];
    const gym = [{ kind: 'scene', name: 'Gym' }];
    // The ready one comes first and still doesn't slip out before the rest is here.
    for (const [id, needs] of [
      [a, cave],
      [b, gym],
      [c, cave],
    ] as const) {
      const r = await call('POST', `/shots/${id}/hold`, { needs, together: true });
      expect(r.body.status).toBe('held');
    }
    await new Promise((r) => setTimeout(r, 1600));
    await s.tick();
    await s.tick();
    expect((await s.shotJobs(a))[0]).toMatchObject({
      status: 'held',
      waiting_reason: 'Ready. It starts once the other shots on hold have Gym in the Library.',
    });
    // One can still be sent by hand.
    const [early] = await s.shotJobs(c);
    expect((await call('POST', `/jobs/${early!.id}/release`)).body.status).toBe('queued');
    expect((await s.shotJobs(a))[0]!.status).toBe('held');

    await s.save('scene', 'Gym');
    await s.tick();
    await s.tick();
    expect((await s.shotJobs(a))[0]!.status).toBe('queued');
    expect((await s.shotJobs(b))[0]!.status).toBe('queued');
  });
});
