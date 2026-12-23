import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { FilmExport } from '@studio/shared';
import { exports } from '../src/db/schema.js';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { ffmpeg, framesIn } from '../src/render/ffmpeg.js';
import { easeSound } from '../src/render/exporter.js';
import { wrap } from '../src/render/titlecard.js';
import { filmApp, makeClip, run } from './film-helpers.js';

let s: Awaited<ReturnType<typeof filmApp>>;
let red: Buffer;
let blue: Buffer;
let silent: Buffer;

beforeAll(async () => {
  const flat = (color: string, size: string) => `color=c=${color}:s=${size}:r=24:d=4`;
  [red, blue, silent] = await Promise.all([
    makeClip({ frames: 53, picture: flat('red', '320x180') }),
    // Another size, as a clip rendered at 480p would be.
    makeClip({ frames: 47, picture: flat('blue', '208x120'), tone: 880 }),
    makeClip({ frames: 24, picture: flat('lime', '320x180'), sound: false }),
  ]);
});
afterEach(async () => {
  await s.app.close();
  s.db.$client.close();
});

const list = async () =>
  (await s.inject('GET', `/projects/${s.project.id}/exports`))
    .json()
    .map((e: unknown) => FilmExport.parse(e)) as FilmExport[];
const start = () => s.inject('POST', `/projects/${s.project.id}/exports`);
const finish = async () => {
  await s.app.exporter.run();
  return (await list())[0]!;
};

/** The film's sound as 16-bit mono at 8 kHz, and how loud it is from one second to another. */
async function soundOf(file: string) {
  const args = ['-v', 'error', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'];
  const { stdout } = await run(ffmpegPath(), args, { encoding: 'buffer', maxBuffer: 1e9 });
  const loud = (from: number, to: number) => {
    let sum = 0;
    const [a, b] = [Math.round(from * 8000), Math.round(to * 8000)];
    for (let i = a; i < b; i++) sum += stdout.readInt16LE(i * 2) ** 2;
    return Math.sqrt(sum / (b - a));
  };
  return { seconds: stdout.length / 16_000, loud };
}

/** The average colour of the first frame from a time on. */
async function colorAt(file: string, t: number) {
  const args = ['-v', 'error', '-ss', `${t}`, '-i', file, '-frames:v', '1', '-vf', 'scale=1:1'];
  args.push('-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
  const { stdout } = await run(ffmpegPath(), args, { encoding: 'buffer' });
  const [r, g, b] = [...stdout] as [number, number, number];
  if (Math.max(r, g, b) < 80) return 'card';
  return r > g && r > b ? 'red' : b > g ? 'blue' : 'green';
}

it('joins trimmed clips and title cards in order, with picture and sound the same length', async () => {
  // 15 shots, so a drift of even one frame a shot would show at the end.
  const titles = Array.from({ length: 15 }, (_, i) => `Shot 100% "${i}": it's`);
  s = await filmApp(titles, 1);
  for (let i = 0; i < 15; i += 3) {
    const a = await s.take(i, red);
    await s.inject('PUT', `/jobs/${a}/trim`, { trim_start_s: 12 / 24, trim_end_s: 10 / 24 });
    await s.take(i + 1, i === 3 ? silent : blue);
  }
  const res = await start();
  expect(res.statusCode).toBe(201);
  expect((await start()).json()).toMatchObject({ detail: { code: 'EXPORTING' } });
  const e = await finish();
  // 5 × (31 + 24) + 4 × 47 + 24 frames.
  const frames = 5 * 55 + 4 * 47 + 24;
  expect(e).toMatchObject({ status: 'done', progress: 1, shots: 15, cards: 5, error: null });
  expect(e.length_s).toBeCloseTo(frames / 24, 5);
  expect(e.name).toMatch(/^The Countdown \d{4}-\d\d-\d\d \d\d\.\d\d\.mp4$/);

  const file = path.join(s.dataDir, 'exports', e.name);
  expect(await readdir(path.join(s.dataDir, 'exports'))).toEqual([e.name]);
  const log = await ffmpeg(['-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-']);
  expect(framesIn(log)).toBe(frames);
  expect(log).toMatch(/h264.*1280x720.* 24 fps/);
  // Every frame sits exactly 1/24 s after the one before, right to the end.
  const probe = ['-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'framecrc', '-'];
  const { stdout } = await run(ffmpegPath(), ['-v', 'error', ...probe]);
  const times = [...stdout.matchAll(/^0,\s*(-?\d+),/gm)].map((m) => Number(m[1]) / 12_288);
  expect(times).toHaveLength(frames);
  expect(Math.max(...times.map((t, i) => Math.abs(t - i / 24)))).toBeLessThan(0.0005);
  expect(log).toMatch(/aac.*48000 Hz, stereo/);
  const sound = await soundOf(file);
  expect(Math.abs(sound.seconds - frames / 24)).toBeLessThan(0.05);

  const order: [string, number][] = [];
  for (let i = 0; i < 15; i += 3)
    order.push(['red', 31], i === 3 ? ['green', 24] : ['blue', 47], ['card', 24]);
  let at = 0;
  const seen: string[] = [];
  for (const [i, [what, n]] of order.entries()) {
    const [from, to] = [at / 24, (at + n) / 24];
    // The first and last frames of the first and last shots, where any drift would show.
    if (i < 4 || i > 11)
      for (const t of [Math.max(0, from - 0.01), to - 1 / 24 - 0.01])
        expect(await colorAt(file, t)).toBe(what);
    const loud = sound.loud(from + 0.06, to - 0.06) > 200;
    seen.push(`${what} ${loud ? 'sound' : 'quiet'}`);
    at += n;
  }
  expect(seen).toEqual(
    order.map(([what]) => `${what} ${what === 'card' || what === 'green' ? 'quiet' : 'sound'}`),
  );
}, 60_000);

it('fills the frame with a clip at H3’s native 1344×768, with no side bars', async () => {
  s = await filmApp(['Rain'], 1);
  // 1344×768 scaled down, the same shape.
  await s.take(0, await makeClip({ frames: 24, picture: 'color=c=red:s=336x192:r=24:d=1' }));
  await start();
  const e = await finish();
  expect(e.status).toBe('done');
  const file = path.join(s.dataDir, 'exports', e.name);
  expect(await ffmpeg(['-i', file], { okCodes: [1] })).toMatch(/1280x720/);
  // The leftmost column of the first frame is the clip's red, not a black bar.
  const args = ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'crop=2:2:0:360'];
  args.push('-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
  const { stdout } = await run(ffmpegPath(), args, { encoding: 'buffer' });
  expect(stdout[0]).toBeGreaterThan(150);
}, 30_000);

it('exports a film with no clips at all, in the project’s shape', async () => {
  s = await filmApp(['Rain', 'The claw'], 1, '9:16');
  await start();
  const e = await finish();
  expect(e).toMatchObject({ status: 'done', cards: 2, length_s: 2 });
  const file = path.join(s.dataDir, 'exports', e.name);
  expect(await ffmpeg(['-i', file], { okCodes: [1] })).toMatch(/720x1280/);
}, 20_000);

it('serves the file in parts and as a download, and deletes it', async () => {
  s = await filmApp(['Rain'], 1);
  expect((await s.inject('GET', '/exports/exp_none/file')).statusCode).toBe(404);
  await start();
  const e = await finish();
  const file = path.join(s.dataDir, 'exports', e.name);
  const bytes = await readFile(file);
  const part = await s.app.inject({ url: e.url!, headers: { range: 'bytes=4-7' } });
  expect(part.statusCode).toBe(206);
  expect(part.body).toBe('ftyp');
  expect(part.headers['content-range']).toBe(`bytes 4-7/${bytes.length}`);
  const all = await s.app.inject({ url: `${e.url}?download` });
  expect(all.rawPayload.equals(bytes)).toBe(true);
  expect(all.headers['content-disposition']).toContain('attachment');
  expect((await s.inject('DELETE', `/exports/${e.id}`)).statusCode).toBe(204);
  expect(existsSync(file)).toBe(false);
  expect(await list()).toEqual([]);
}, 20_000);

it('stops when asked, and starts again after the studio closed on it', async () => {
  s = await filmApp(['Rain', 'Claw', 'Run'], 60);
  await start();
  const [one] = await list();
  await s.inject('DELETE', `/exports/${one!.id}`);
  expect(await list()).toEqual([]);
  expect(await readdir(path.join(s.dataDir, 'exports'))).toEqual([]);

  await start();
  await s.app.exporter.stop();
  expect((await list())[0]!.status).toBe('running');
  const { FilmExporter } = await import('../src/render/exporter.js');
  const dir = path.join(s.dataDir, 'exports');
  s.db
    .update(exports)
    .set({
      pieces: [
        { ...{ code: 'S1-C1', title: 'Rain', description: '' }, sha256: null, from: 0, frames: 24 },
      ],
    })
    .run();
  const again = new FilmExporter(s.db, s.blobs, dir, { warn: () => {} });
  again.start();
  await again.run();
  expect((await list())[0]!.status).toBe('done');
}, 20_000);

it('says which clip is at fault when an export fails', async () => {
  s = await filmApp(['Rain'], 1);
  await s.take(0, red);
  await s.inject('GET', `/projects/${s.project.id}/film`);
  const sha = (await s.inject('GET', `/projects/${s.project.id}/film`)).json().shots[0].clip.url;
  await writeFile(s.blobs.pathOf(sha.split('/').at(-1)), 'broken');
  await start();
  const e = await finish();
  expect(e).toMatchObject({ status: 'failed', url: null });
  expect(e.error).toContain('S1-C1');
});

it('slides a joined clip’s sound into place, back to none by its end', () => {
  const n = 48_000;
  const tone = (i: number) => Math.round(9000 * Math.sin((2 * Math.PI * 440 * i) / 48_000));
  const all = Buffer.alloc((n + 1000) * 4);
  for (let i = 0; i < n + 1000; i++) for (const ch of [0, 2]) all.writeInt16LE(tone(i), i * 4 + ch);
  const out = Buffer.alloc(n * 4);
  easeSound(all, out, 1000 * 4, 400);
  for (const [i, shift] of [
    [0, 400],
    [n / 2, 200],
    [n - 1, 0],
  ] as const)
    expect(Math.abs(out.readInt16LE(i * 4 + 2) - tone(1000 + i + shift))).toBeLessThan(5);
});

it('breaks card text into lines and cuts long text short', () => {
  expect(wrap('Rain falls on the street', 10, 5)).toEqual(['Rain falls', 'on the', 'street']);
  expect(wrap('one two three four five', 8, 2)).toEqual(['one two', 'three…']);
  expect(wrap('abcdefghijkl', 5, 5)).toEqual(['abcde', 'fghij', 'kl']);
});
