import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { makeApp, multipart, png } from './helpers.js';

let app: FastifyInstance;
afterEach(() => app?.close());

/** A noisy picture, so its file is big. */
async function noisy(w: number, h: number, ext: string, pixels: string) {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'studio-')), `big.${ext}`);
  const src = `nullsrc=s=${w}x${h},geq=random(1)*255:128:128,format=${pixels}`;
  const r = spawnSync(ffmpegPath(), ['-f', 'lavfi', '-i', src, '-frames:v', '1', '-y', file]);
  expect(r.status).toBe(0);
  return readFile(file);
}

async function add(data: Buffer, type: string) {
  const r = await app.inject({
    method: 'POST',
    url: '/api/library/import',
    ...multipart({ kind: 'scene', name: 'Tunnel' }, { name: 'a', type, data }),
  });
  expect(r.statusCode).toBe(201);
  return (r.json() as { asset: { latest: { url: string } } }).asset.latest.url;
}
const get = (url: string) => app.inject({ method: 'GET', url });
/** Width and height from a JPEG's frame header. */
function jpegSize(b: Buffer) {
  for (let i = 2; i < b.length; i += 2 + b.readUInt16BE(i + 2))
    if (b[i + 1] === 0xc0) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
  return null;
}

describe('small copies of pictures', () => {
  it('serves a big picture small, in both sizes, and keeps the file', async () => {
    app = await makeApp();
    const data = await noisy(1600, 900, 'png', 'rgb24');
    const url = await add(data, 'image/png');
    // Both at once share one piece of work.
    const [thumb, panel] = await Promise.all(
      [480, 1280].map((side) => get(`${url}/preview?side=${side}`)),
    );
    expect(thumb!.headers['content-type']).toBe('image/jpeg');
    expect(thumb!.headers['cache-control']).toContain('immutable');
    expect(jpegSize(thumb!.rawPayload)).toEqual([480, 270]);
    expect(jpegSize(panel!.rawPayload)).toEqual([1280, 720]);
    expect((await get(url)).rawPayload.equals(data)).toBe(true);
  });

  it('keeps see-through pictures see-through', async () => {
    app = await makeApp();
    const url = await add(await noisy(900, 900, 'png', 'rgba'), 'image/png');
    const r = await get(`${url}/preview?side=480`);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.rawPayload.readUInt32BE(16)).toBe(480);
    expect(r.rawPayload[25]).toBe(6);
  });

  it('sends small, sideways and unreadable pictures as they are', async () => {
    app = await makeApp();
    const tiny = png(1);
    expect((await get(`${await add(tiny, 'image/png')}/preview?side=480`)).rawPayload).toEqual(
      tiny,
    );
    const photo = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 16]),
      Buffer.from('Exif\0\0'),
      Buffer.alloc(300_000, 1),
    ]);
    const broken = Buffer.alloc(300_000, 7);
    for (const [data, type] of [
      [photo, 'image/jpeg'],
      [broken, 'image/png'],
    ] as const) {
      const r = await get(`${await add(data, type)}/preview?side=480`);
      expect(r.statusCode).toBe(200);
      expect(r.rawPayload.equals(data)).toBe(true);
      expect(r.headers['cache-control']).not.toContain('immutable');
    }
  });

  it('refuses other sizes and files that are not there', async () => {
    app = await makeApp();
    const url = await add(png(2), 'image/png');
    expect((await get(`${url}/preview?side=99`)).statusCode).toBe(422);
    expect((await get(`/api/files/${'a'.repeat(64)}/preview?side=480`)).statusCode).toBe(404);
  });
});
