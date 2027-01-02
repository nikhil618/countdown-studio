import { afterEach, beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Film, Trim } from '@studio/shared';
import { jobs, takeLog } from '../src/db/schema.js';
import { filmApp, makeClip } from './film-helpers.js';

let s: Awaited<ReturnType<typeof filmApp>>;
let clip: Buffer;
let other: Buffer;

beforeAll(async () => {
  clip = await makeClip({ frames: 53 });
  other = await makeClip({ frames: 36, tone: 660 });
});
afterEach(async () => {
  await s.app.close();
  s.db.$client.close();
});

const film = async () =>
  Film.parse((await s.inject('GET', `/projects/${s.project.id}/film`)).json());

it('plays the chosen take, else the newest, else a card for the planned length', async () => {
  s = await filmApp(['One', 'Two', 'Three', 'Four']);
  const a = await s.take(0, clip);
  await s.take(0, other);
  await s.take(1, clip);
  const newest = await s.take(1, other);
  await s.take(3, Buffer.from('not a clip'));
  await s.inject('PUT', `/shots/${s.shots[0]!.id}/cut`, { job_id: a });

  const f = await film();
  expect(f.shots.map((x) => x.code)).toEqual(['S1-C1', 'S1-C2', 'S1-C3', 'S1-C4']);
  expect(f.shots[0]!.clip).toMatchObject({ job_id: a, chosen: true, clip_s: 53 / 24 });
  expect(f.shots[1]!.clip).toMatchObject({ job_id: newest, chosen: false, clip_s: 1.5 });
  expect(f.shots[2]).toMatchObject({ clip: null, length_s: 2, takes: 0 });
  // A clip that can't be read plays as a card too.
  expect(f.shots[3]).toMatchObject({ clip: null, length_s: 2, takes: 1 });
  expect(f.length_s).toBeCloseTo(53 / 24 + 1.5 + 4, 5);
});

it('puts the newest take that plays of every shot in the cut', async () => {
  s = await filmApp(['One', 'Two', 'Three', 'Four', 'Five']);
  const old = await s.take(0, clip);
  const draft = await s.take(0, other);
  s.db
    .update(jobs)
    .set({ inputs: { pictures: [], audios: [], draft: true } })
    .where(eq(jobs.id, draft))
    .run();
  const only = await s.take(1, clip);
  // The newest of this shot can't be read, so the one before it is used.
  const plays = await s.take(3, clip);
  await s.take(3, Buffer.from('not a clip'));
  const kept = await s.take(4, clip);
  await s.inject('PUT', `/shots/${s.shots[0]!.id}/cut`, { job_id: old });
  await s.inject('PUT', `/shots/${s.shots[4]!.id}/cut`, { job_id: kept });
  expect((await film()).shots.map((x) => x.latest)).toEqual([
    { job_id: draft, draft: true },
    { job_id: only, draft: false },
    undefined,
    { job_id: plays, draft: false },
    undefined,
  ]);

  const r = await s.inject('POST', `/projects/${s.project.id}/cut/latest`);
  expect(r.statusCode).toBe(200);
  const f = Film.parse(r.json());
  expect(f.shots.map((x) => x.clip && [x.clip.job_id, x.clip.chosen])).toEqual([
    [draft, true],
    [only, true],
    null,
    [plays, true],
    [kept, true],
  ]);
  expect(f.shots.some((x) => x.latest)).toBe(false);
  expect(f.record.shots_chosen).toBe(4);
  const log = s.db.select().from(takeLog).all();
  expect(log.find((x) => x.jobId === old)!.chosenAt).toBeNull();
  expect(log.find((x) => x.jobId === draft)!.chosenAt).toBeTruthy();
});

it('trims a take to whole frames, keeps the file, and refuses to trim it all away', async () => {
  s = await filmApp(['One']);
  const id = await s.take(0, clip);
  const trim = (b: unknown) => s.inject('PUT', `/jobs/${id}/trim`, b);
  const r = await trim({ trim_start_s: 0.51, trim_end_s: 0.2 });
  expect(Trim.parse(r.json())).toEqual({ trim_start_s: 12 / 24, trim_end_s: 5 / 24 });
  const f = await film();
  expect(f.shots[0]!.length_s).toBeCloseTo(36 / 24, 5);
  expect(f.shots[0]!.clip!.clip_s).toBeCloseTo(53 / 24, 5);

  const all = await trim({ trim_start_s: 1.5, trim_end_s: 0.7 });
  expect(all.statusCode).toBe(400);
  expect(all.json()).toMatchObject({ detail: { code: 'TRIMMED_AWAY' } });
  expect((await trim({ trim_start_s: -1, trim_end_s: 0 })).statusCode).toBe(422);
  expect((await film()).shots[0]!.clip!.trim_start_s).toBe(0.5);
});

it('remembers every take after it, its shot or its project is deleted', async () => {
  s = await filmApp(['One', 'Two']);
  const a = await s.take(0, clip);
  const b = await s.take(0, other);
  await s.take(1, clip);
  await s.inject('PUT', `/shots/${s.shots[0]!.id}/cut`, { job_id: b });
  expect((await film()).record).toMatchObject({ takes: 3, deleted: 0, per_chosen_shot: 3 });

  await s.inject('DELETE', `/shots/${s.shots[0]!.id}/takes`, { job_ids: [a], reason: 'deformed' });
  const two = s.shots[1]!;
  expect(
    (await s.inject('DELETE', `/shots/${two.id}`, { expected_revision: two.revision })).statusCode,
  ).toBe(204);
  expect((await film()).record).toEqual({
    takes: 3,
    deleted: 2,
    shots_chosen: 1,
    per_chosen_shot: 3,
    gpu_seconds: expect.closeTo(90, 1),
    reasons: [{ reason: 'deformed', takes: 1 }],
  });

  await s.inject('DELETE', `/projects/${s.project.id}`, { confirmation: 'The Countdown' });
  expect(s.db.select().from(jobs).all()).toHaveLength(0);
  const log = s.db.select().from(takeLog).all();
  expect(log.every((r) => r.deletedAt)).toBe(true);
  expect(log.find((r) => r.jobId === b)).toMatchObject({ shotTitle: 'One' });
  expect(log.find((r) => r.jobId === b)!.chosenAt).toBeTruthy();
});

it('does not count renders that fail or workflow tests', async () => {
  s = await filmApp(['One']);
  const id = await s.take(0, clip);
  s.db.delete(takeLog).run();
  s.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, id)).run();
  s.db.update(jobs).set({ status: 'failed' }).where(eq(jobs.id, id)).run();
  s.db.update(jobs).set({ kind: 'workflow_test', status: 'running' }).run();
  s.db.update(jobs).set({ status: 'succeeded' }).run();
  const r = (await film()).record;
  expect(r).toMatchObject({ takes: 0, per_chosen_shot: null });
});
