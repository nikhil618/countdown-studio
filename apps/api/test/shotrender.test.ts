import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Job, ShotRender } from '@studio/shared';
import { jobs, pods } from '../src/db/schema.js';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { pictureOf } from '../src/render/ffmpeg.js';
import { filmApp, makeClip } from './film-helpers.js';

const run = promisify(execFile);
let s: Awaited<ReturnType<typeof filmApp>>;
beforeEach(async () => {
  s = await filmApp(['Grate', 'Kai', 'Claw'], 5);
});
afterEach(() => s.app.close());

const file = { sha256: 'x', mime: 'application/octet-stream', filename: 'x' };
const set = (id: string, values: Partial<typeof jobs.$inferInsert>) =>
  s.db.update(jobs).set(values).where(eq(jobs.id, id)).run();
const view = async (i: number) => {
  const r = await s.inject('GET', `/shots/${s.shots[i]!.id}/render`);
  expect(r.statusCode, r.body).toBe(200);
  return ShotRender.parse(r.json());
};
const cut = (i: number, job_id: string | null) =>
  s.inject('PUT', `/shots/${s.shots[i]!.id}/cut`, { job_id });
/** A take that keeps its last frames, put in the cut. */
const kept = async (i: number, clip: Buffer) => {
  const id = await s.take(i, clip);
  set(id, { takeData: file });
  await cut(i, id);
  return id;
};
const after = (job_id: string, drop = 17) =>
  ({
    pictures: [],
    audios: [],
    joins: { after: { job_id, shot_id: s.shots[0]!.id, file, drop, sound: drop } },
  }) as never;

/** One picture source cut in two, the second half starting on the 22 shared frames. */
async function halves() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'halves-'));
  const whole = path.join(dir, 'whole.mp4');
  await writeFile(whole, await makeClip({ frames: 200 }));
  const part = async (from: number, to: number) => {
    const out = path.join(dir, `${from}.mp4`);
    const [v, a] = [`trim=start_frame=${from}:end_frame=${to}`, `atrim=${from / 24}:${to / 24}`];
    const args = [
      '-vf',
      `${v},setpts=PTS-STARTPTS`,
      '-af',
      `${a},asetpts=PTS-STARTPTS`,
      '-preset',
      'ultrafast',
      out,
    ];
    await run(ffmpegPath(), ['-v', 'error', '-i', whole, ...args]);
    return readFile(out);
  };
  // 107 frames with the last 17 dropped: the shared ones are 68 to 90.
  return [await part(0, 107), await part(68, 175)] as const;
}

describe('the shot page’s joins', () => {
  it('says what each state means, with take numbers, and only about this shot', async () => {
    const clip = await makeClip({ frames: 107 });
    const [a, b] = [s.shots[0]!, s.shots[1]!];
    expect((await view(1)).before).toMatchObject({ state: 'cut', take: null, theirs: false });
    await s.inject('PUT', `/shots/${b.id}/join`, { start: true });
    expect((await view(1)).before!.note).toBe(
      'No approved take for S1-C1. Render S1-C1, then press Use in the cut there. S1-C2 is made from it.',
    );

    const old = await s.take(0, clip);
    expect((await view(1)).before!.note).toBe(
      'No approved take for S1-C1. It has a finished one: open S1-C1 and press Use in the cut. S1-C2 is made from it.',
    );
    await cut(0, old);
    let v = await view(1);
    expect(v.before).toMatchObject({ state: 'ready', take: { number: 1, has_data: false } });
    expect(v.before!.note).toContain('they are read from its video');
    expect(v.handoff).toMatchObject({ number: 1, picture_url: `/api/jobs/${old}/frame?n=-18` });

    const second = await kept(0, clip);
    v = await view(1);
    expect(v.before!.note).toBe(
      'Render S1-C2 and it starts on the last 22 frames of S1-C1’s take 2, with no cut.',
    );
    expect(v.handoff).toMatchObject({
      ...{ code: 'S1-C1', number: 2 },
      picture_url: `/api/jobs/${second}/frame?n=-18`,
    });

    // The new take fits, but plays only once it is in the cut.
    const mine = await s.take(1, clip);
    set(mine, { inputs: after(second) });
    v = await view(1);
    expect(v.before).toMatchObject({ state: 'ready', fits: { job_id: mine, number: 1 } });
    expect(v.before!.clip_url).toBeNull();
    await cut(1, mine);
    v = await view(1);
    expect(v.before).toMatchObject({
      ...{ state: 'joined', fits: null, note: 'S1-C1 and S1-C2 play as one take.' },
      clip_url: `/api/jobs/${second}/into/${mine}`,
    });
    // Seen from the other shot, the join is S1-C2's own setting.
    expect((await view(0)).after).toMatchObject({ theirs: true, state: 'joined' });

    await kept(0, clip);
    expect((await view(1)).before!.note).toBe(
      'S1-C1’s take in the cut is now take 3, but S1-C2’s take 1 was made from take 2. Render S1-C2 again to join them, or put take 2 of S1-C1 back in the cut.',
    );
    expect(a.code).toBe('S1-C1');
  });

  it('gives frames of a take and a clip that plays across the join', async () => {
    const [first, second] = await halves();
    const a = await kept(0, first);
    const b = await s.take(1, second);
    set(b, { inputs: after(a) });
    const picture = await s.inject('GET', `/jobs/${a}/frame?n=-1`);
    expect(picture.headers['content-type']).toBe('image/jpeg');
    expect(picture.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect((await s.inject('GET', `/jobs/${a}/frame?n=x`)).statusCode).toBe(422);
    expect((await s.inject('GET', `/jobs/${b}/into/${a}`)).statusCode).toBe(400);

    const [clip, again] = await Promise.all(
      [1, 2].map(() => s.inject('GET', `/jobs/${a}/into/${b}`)),
    );
    expect(clip!.statusCode, clip!.body.slice(0, 200)).toBe(200);
    expect(again!.rawPayload).toEqual(clip!.rawPayload);
    const to = path.join(s.dataDir, 'seam.mp4');
    await writeFile(to, clip!.rawPayload);
    expect(await pictureOf(to)).toEqual({ frames: 96, fps: 24 });
    const part = await s.app.inject({
      ...{ method: 'GET', url: `/api/jobs/${a}/into/${b}` },
      headers: { range: 'bytes=0-9' },
    });
    expect(part.statusCode).toBe(206);

    // The two halves are one source, so a check across the seam finds no jump.
    await s.app.clipChecker.run();
    const got = async (id: string) => Job.parse((await s.inject('GET', `/jobs/${id}`)).json());
    expect((await got(b)).clip_check!.joins).toEqual({ after: true, before: null });
    expect((await got(a)).clip_check!.joins).toBeUndefined();
    expect((await view(1)).job!.steps.at(-1)).toEqual({
      ...{ name: 'Checking the join', state: 'done' },
      detail: 'The first 22 frames are S1-C1’s last 22.',
    });

    // The shared frames can match and H3 still cut away right after them.
    set(b, {
      clipCheck: { cuts: [0.92], bars: [], error: null, joins: { after: true, before: null } },
    });
    const cutAway = (await view(1)).job!.steps.at(-1)!;
    expect(cutAway.state).toBe('problem');
    expect(cutAway.detail).toContain('cuts to another view at 0.9 s');

    // One that starts somewhere else is called out.
    set(b, { clipCheck: null, inputs: after(a, 60) });
    await s.app.clipChecker.run();
    expect((await got(b)).clip_check!.joins!.after).toBe(false);
    expect((await view(1)).job!.steps.at(-1)!.state).toBe('problem');
  }, 20_000);

  it('plays a join of clips without sound', async () => {
    const clip = await makeClip({ frames: 107, sound: false });
    const [a, b] = [await kept(0, clip), await s.take(1, clip)];
    set(b, { inputs: after(a) });
    expect((await s.inject('GET', `/jobs/${a}/into/${b}`)).statusCode).toBe(200);
  });
});

describe('a render’s steps', () => {
  const at = (sec: number) => new Date(Date.UTC(2026, 11, 23, 14, 0, sec)).toISOString();
  const add = (id: string, values: Partial<typeof jobs.$inferInsert>) =>
    s.db
      .insert(jobs)
      .values({
        ...{ id, kind: 'shot_video', workflowId: 'wf', status: 'queued', seed: 7, prompt: 'x' },
        ...{ projectId: s.project.id, shotId: s.shots[1]!.id, width: 1280, height: 720 },
        ...{ frames: 100, createdAt: at(100), outputs: [] },
        inputs: { pictures: [file, file], audios: [] } as never,
        ...values,
      })
      .run();
  const now = async () => (await view(1)).job!.steps.find((x) => x.state === 'now')!;

  it('follows a job from the queue to your disk, and times it by past renders', async () => {
    s.db
      .insert(pods)
      .values({ id: 'pod', name: 'Pod 2', url: 'http://127.0.0.1:1', createdAt: 't' })
      .run();
    for (const [i, sec] of [60, 100, 80].entries())
      add(`past${i}`, {
        ...{ status: 'succeeded', shotId: s.shots[2]!.id, createdAt: at(i), frames: 50 },
        ...{ renderStartedAt: at(0), finishedAt: at(sec) },
      });
    expect((await view(1)).job).toBeNull();
    add('first', { shotId: s.shots[2]!.id, createdAt: at(50) });
    add('job', {});
    let v = await view(1);
    expect(v.job).toMatchObject({ busy: true, estimate: { seconds: 160, renders: 3 } });
    expect(v.job!.steps.map((x) => x.state)).toEqual(['now', 'todo', 'todo', 'todo', 'todo']);
    expect((await now()).detail).toContain('1 job queued before it.');
    expect(v.plan).toMatchObject({ size: '1280 by 720, 100 frames.', workflow: 'H3, v1', seed: 7 });

    set('job', { status: 'uploading', podId: 'pod', startedAt: at(110) });
    expect(await now()).toMatchObject({ name: 'Sending to Pod 2', detail: '2 pictures.' });
    set('job', { status: 'running' });
    expect((await now()).detail).toBe('Pod 2 is about to start.');
    set('job', { renderStartedAt: at(120) });
    expect((await now()).detail).toBe('About 2 min 40 s, from the last 3 renders.');
    expect((await view(1)).job!.render_started_at).toBe(at(120));
    set('job', { status: 'downloading' });
    expect((await now()).name).toBe('Saving the take');
    set('job', { status: 'succeeded', finishedAt: at(215) });
    v = await view(1);
    expect(v.job!.busy).toBe(false);
    expect(v.job!.steps[2]!.detail).toBe('Took 1 min 35 s.');

    add('bad', { status: 'failed', createdAt: at(300), error: 'Out of memory.' });
    set('bad', { podId: 'pod', startedAt: at(301), renderStartedAt: at(302) });
    expect((await view(1)).job!.steps[2]).toMatchObject({
      ...{ state: 'problem', detail: 'Out of memory.' },
    });
  });
});
