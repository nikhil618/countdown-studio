import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { Job, type StudioEvent } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { jobs, workflows } from '../src/db/schema.js';
import { checkClip, ffmpegPath } from '../src/render/clipcheck.js';
import { byteRange } from '../src/routes/files.js';
import { BlobStore } from '../src/lib/blobs.js';
import { ensureBlob } from '../src/store/library.js';
import { makeApp } from './helpers.js';

const run = promisify(execFile);
let dir: string;

/** Makes a 24 fps test clip from an ffmpeg filter graph that ends in [v]. */
async function clip(name: string, graph: string) {
  const file = path.join(dir, `${name}.mp4`);
  await run(ffmpegPath(), [
    ...['-v', 'error', '-y', '-filter_complex', graph, '-map', '[v]'],
    ...['-r', '24', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', file],
  ]);
  return file;
}

/** Two pictures with nothing in common: a still with moving noise, and a drifting pattern. */
const A = 'smptebars=s=320x180:r=24:d=2,noise=alls=12:allf=t,format=yuv420p,setsar=1';
const B = 'mandelbrot=s=320x180:r=24,trim=duration=2,format=yuv420p,setsar=1';

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'clips-'));
});

// Encoding and decoding clips takes a while on a busy machine.
describe('checkClip', { timeout: 30_000 }, () => {
  it('finds a hard cut and where it is', async () => {
    const f = await clip('cut', `${A}[a];${B}[b];[a][b]concat=n=2[v]`);
    const r = await checkClip(f);
    expect(r.cuts).toEqual([2]);
    expect(r.bars).toEqual([]);
  });

  it('finds a cut blended over a few frames once', async () => {
    const mix = 'clip((T-1.5)/0.17,0,1)';
    const f = await clip(
      'blend',
      `${A}[a];${B}[b];[a][b]blend=all_expr='A*(1-${mix})+B*${mix}':shortest=1[v]`,
    );
    const r = await checkClip(f);
    expect(r.cuts).toHaveLength(1);
    expect(Math.abs(r.cuts[0]! - 1.6)).toBeLessThan(0.15);
  });

  it('leaves movement, camera moves and lights coming on alone', async () => {
    const pan = await clip('pan', `testsrc2=s=640x360:r=24:d=2,crop=320:180:x='n*6':y='n*3'[v]`);
    const light = await clip('light', `${A},eq=brightness=0.25:enable='gte(n,24)'[v]`);
    const flash = await clip('flash', `${A},eq=brightness=0.4:enable='between(n,20,22)'[v]`);
    for (const f of [pan, light, flash]) expect((await checkClip(f)).cuts).toEqual([]);
  });

  it('measures black bars, and ignores a black clip', async () => {
    const pillar = await clip('pillar', `${A},crop=240:180,pad=320:180:40:0[v]`);
    expect((await checkClip(pillar)).bars).toEqual([
      { side: 'left', percent: expect.closeTo(13, -1) },
      { side: 'right', percent: expect.closeTo(13, -1) },
    ]);
    const black = await clip('black', 'color=black:s=320x180:r=24:d=2[v]');
    expect(await checkClip(black)).toEqual({ cuts: [], bars: [] });
  });

  it('says so when the file is not a clip', async () => {
    const f = path.join(dir, 'broken.mp4');
    await writeFile(f, 'fake mp4 bytes');
    await expect(checkClip(f)).rejects.toThrow();
  });
});

describe('byteRange', () => {
  it('reads the ranges browsers send', () => {
    expect(byteRange(undefined, 100)).toBeUndefined();
    expect(byteRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 });
    expect(byteRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 });
    expect(byteRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 });
    expect(byteRange('bytes=-20', 100)).toEqual({ start: 80, end: 99 });
    expect(byteRange('bytes=100-', 100)).toBe('outside');
    expect(byteRange('bytes=0-1,5-6', 100)).toBeUndefined();
  });
});

describe('ClipChecker', { timeout: 30_000 }, () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function withClips(files: Record<string, Buffer>) {
    const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
    const db = openDb(path.join(data, 'studio.db'));
    const blobs = new BlobStore(path.join(data, 'blobs'));
    db.insert(workflows)
      .values({
        ...{ id: 'wf', family: 'wf', version: 1, name: 'H3', purpose: 'shot_video' },
        ...{ source: 'custom', filename: 'h3.json', graph: {}, mapping: {}, createdAt: 't' },
      })
      .run();
    const { Readable } = await import('node:stream');
    for (const [id, bytes] of Object.entries(files)) {
      const { sha256 } = await blobs.put(Readable.from([bytes]));
      ensureBlob(db, { sha256, bytes: bytes.length, mime: 'video/mp4', filename: 'c.mp4' });
      db.insert(jobs)
        .values({
          ...{ id, kind: 'shot_video', workflowId: 'wf', status: 'succeeded', seed: 1 },
          ...{ width: 320, height: 180, prompt: 'x', createdAt: id },
          inputs: { pictures: [], audios: [] },
          outputs: [{ sha256, filename: 'c.mp4', mime: 'video/mp4', bytes: bytes.length }],
        })
        .run();
    }
    app = await makeApp({ DATA_DIR: data }, { db });
    return { app, db };
  }
  const get = async (a: FastifyInstance, id: string) =>
    Job.parse((await a.inject({ method: 'GET', url: `/api/jobs/${id}` })).json());

  it('checks finished clips, saves the result and tells the screens', async () => {
    const cut = await readFile(await clip('cut2', `${A}[a];${B}[b];[a][b]concat=n=2[v]`));
    const { app, db } = await withClips({ good: cut, broken: Buffer.from('nope') });
    expect((await get(app, 'good')).clip_check).toBeNull();
    const seen: StudioEvent[] = [];
    const stop = app.events.subscribe((e) => seen.push(e));
    await app.clipChecker.run();
    stop();
    expect((await get(app, 'good')).clip_check).toEqual({ cuts: [2], bars: [], error: null });
    // The player can ask for part of the clip, which is how it jumps to a cut.
    const url = (await get(app, 'good')).outputs[0]!.url;
    const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=4-7' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 4-7/${cut.length}`);
    expect(part.rawPayload).toEqual(cut.subarray(4, 8));
    // One it can't read doesn't stop the others, and isn't tried over and over.
    expect((await get(app, 'broken')).clip_check?.error).toBeTruthy();
    expect(seen.map((e) => e.type === 'job' && e.id).sort()).toEqual(['broken', 'good']);

    // After a restart only the unreadable one is tried again.
    db.update(jobs)
      .set({ clipCheck: { cuts: [9], bars: [], error: null } })
      .where(eq(jobs.id, 'good'))
      .run();
    app.clipChecker.start(60_000);
    await app.clipChecker.run();
    expect((await get(app, 'good')).clip_check?.cuts).toEqual([9]);
    expect((await get(app, 'broken')).clip_check?.error).toBeTruthy();
    db.$client.close();
  });
});
