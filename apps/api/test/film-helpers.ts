import { execFile } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { ProjectDetail } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { jobs, workflows } from '../src/db/schema.js';
import { BlobStore } from '../src/lib/blobs.js';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { ensureBlob } from '../src/store/library.js';
import { makeApp } from './helpers.js';

export const run = promisify(execFile);

/** A clip like the ones H3 makes: 24 fps with 32 kHz sound, `frames` long. */
export async function makeClip(o: {
  frames: number;
  size?: string;
  /** An ffmpeg picture source; a test pattern by default. */
  picture?: string;
  tone?: number;
  sound?: boolean;
}): Promise<Buffer> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clip-'));
  const s = o.frames / 24;
  const picture = o.picture ?? `testsrc2=s=${o.size ?? '320x180'}:r=24:d=${s}`;
  const sound = ['-f', 'lavfi', '-i', `sine=${o.tone ?? 440}:r=32000:d=${s}`];
  await run(ffmpegPath(), [
    ...['-v', 'error', '-y', '-f', 'lavfi', '-i', picture],
    ...(o.sound === false ? [] : [...sound, '-c:a', 'aac', '-ac', '2']),
    ...[
      '-frames:v',
      `${o.frames}`,
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      path.join(dir, 'c.mp4'),
    ],
  ]);
  return readFile(path.join(dir, 'c.mp4'));
}

/** A studio with one project and `titles.length` shots of `seconds` each, and a way to add takes. */
export async function filmApp(titles: string[], seconds = 2, frame_shape = '16:9') {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  const db = openDb(path.join(dataDir, 'studio.db'));
  const blobs = new BlobStore(path.join(dataDir, 'blobs'));
  const app: FastifyInstance = await makeApp({ DATA_DIR: dataDir }, { db });
  db.insert(workflows)
    .values({
      ...{ id: 'wf', family: 'wf', version: 1, name: 'H3', purpose: 'shot_video' },
      ...{ source: 'custom', filename: 'h3.json', graph: {}, mapping: {}, createdAt: 't' },
    })
    .run();
  const inject = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object });
  const made = await inject('POST', '/projects', {
    name: 'The Countdown',
    frame_shape,
    pattern: 'takes',
  });
  const { project } = ProjectDetail.parse(made.json());
  await inject('POST', `/projects/${project.id}/shots`, {
    request_id: 'shots',
    shots: titles.map((title) => ({
      ...{ part: 'Opening', title, description: `${title} happens.`, duration_s: seconds },
    })),
  });
  const { shots } = ProjectDetail.parse((await inject('GET', `/projects/${project.id}`)).json());
  let made_n = 0;
  /** A finished take, by way of a running render like the real thing. */
  const take = async (i: number, clip: Buffer) => {
    const id = `job_${++made_n}`;
    const { sha256 } = await blobs.put(Readable.from([clip]));
    const file = { sha256, bytes: clip.length, mime: 'video/mp4', filename: 'c.mp4' };
    ensureBlob(db, file);
    const at = (s: number) => new Date(Date.UTC(2026, 11, 23, 12, made_n, s)).toISOString();
    db.insert(jobs)
      .values({
        ...{ id, kind: 'shot_video', workflowId: 'wf', status: 'running', seed: 1 },
        ...{ projectId: project.id, shotId: shots[i]!.id, width: 320, height: 180 },
        ...{ prompt: 'x', createdAt: at(0), startedAt: at(0) },
        inputs: { pictures: [], audios: [] },
        outputs: [],
      })
      .run();
    db.update(jobs)
      .set({ status: 'succeeded', finishedAt: at(30), outputs: [file] })
      .where(eq(jobs.id, id))
      .run();
    return id;
  };
  return { app, db, blobs, dataDir, inject, project, shots, take };
}
