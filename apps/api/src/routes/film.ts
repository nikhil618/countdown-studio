import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Trim } from '@studio/shared';
import type { Db } from '../db/index.js';
import type { BlobStore } from '../lib/blobs.js';
import { parse } from '../lib/http.js';
import { getFilm, setTrim } from '../store/film.js';

const Id = z.object({ id: z.string() });

export async function filmRoutes(app: FastifyInstance, opts: { db: Db; blobs: BlobStore }) {
  const { db, blobs } = opts;
  /** Every shot in order with the clip it plays, and how many takes it took to get here. */
  app.get('/projects/:id/film', async (req) => getFilm(db, blobs, parse(Id, req.params).id));
  app.put('/jobs/:id/trim', async (req) =>
    setTrim(db, blobs, parse(Id, req.params).id, parse(Trim, req.body)),
  );
}
