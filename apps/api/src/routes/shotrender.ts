import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest, notFound, parse } from '../lib/http.js';
import type { Stills } from '../render/stills.js';
import { framesOf, lengthOf, videoOf } from '../store/film.js';
import { jobRow } from '../store/jobs.js';
import { getShotRender, joinParts } from '../store/shotrender.js';
import { sendClip } from './files.js';

const Id = z.object({ id: z.string() });
/** What these addresses give never changes: another take has another address. */
const KEEP = 'public, max-age=31536000, immutable';

export async function shotRenderRoutes(
  app: FastifyInstance,
  opts: { db: Db; blobs: BlobStore; stills: Stills },
) {
  const { db, blobs, stills } = opts;
  const clip = (jobId: string) => {
    const file = videoOf(jobRow(db, jobId));
    if (!file) throw notFound('The clip');
    return { sha256: file.sha256, file: blobs.pathOf(file.sha256) };
  };
  const made = (work: Promise<string>) =>
    work.catch(() => {
      throw badRequest({ code: 'BAD_CLIP', message: 'The clip file can’t be read.' });
    });

  /** How a shot meets the ones beside it, what its render is sent with, and how far it is. */
  app.get('/shots/:id/render', async (req) => getShotRender(db, parse(Id, req.params).id));

  /** One frame of a take as a small JPEG. n: from 0, or from the end with -1 as the last. */
  app.get('/jobs/:id/frame', async (req, reply) => {
    const { n } = parse(z.object({ n: z.coerce.number().int().min(-9999).max(9999) }), req.query);
    const file = await made(stills.frame(clip(parse(Id, req.params).id), n));
    return reply
      .header('content-type', 'image/jpeg')
      .header('cache-control', KEEP)
      .send(createReadStream(file));
  });

  /** A few seconds across the join of two takes, as the film plays it. */
  app.get('/jobs/:id/into/:next', async (req, reply) => {
    const p = parse(Id.extend({ next: z.string() }), req.params);
    const first = jobRow(db, p.id);
    const long = await lengthOf(db, blobs, first, clip(p.id).sha256);
    const parts = joinParts(first, jobRow(db, p.next), framesOf(long ?? 0));
    if (!parts)
      throw badRequest({ code: 'NOT_JOINED', message: 'These two takes were not made to join.' });
    const file = await made(
      stills.join(
        { ...clip(p.id), drop: parts.drop },
        { ...clip(p.next), skip: parts.skip, shift: parts.shift },
      ),
    );
    reply.header('cache-control', KEEP);
    return sendClip(req, reply, file, (await stat(file)).size);
  });
}
