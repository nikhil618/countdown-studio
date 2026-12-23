import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Trim } from '@studio/shared';
import type { Db } from '../db/index.js';
import type { BlobStore } from '../lib/blobs.js';
import { parse } from '../lib/http.js';
import { byteRange } from './files.js';
import type { FilmExporter } from '../render/exporter.js';
import { getFilm, setTrim } from '../store/film.js';

const Id = z.object({ id: z.string() });

export async function filmRoutes(
  app: FastifyInstance,
  opts: { db: Db; blobs: BlobStore; exporter: FilmExporter },
) {
  const { db, blobs, exporter } = opts;
  /** Every shot in order with the clip it plays, and how many takes it took to get here. */
  app.get('/projects/:id/film', async (req) => getFilm(db, blobs, parse(Id, req.params).id));
  app.put('/jobs/:id/trim', async (req) =>
    setTrim(db, blobs, parse(Id, req.params).id, parse(Trim, req.body)),
  );

  app.get('/projects/:id/exports', async (req) => exporter.list(parse(Id, req.params).id));
  app.post('/projects/:id/exports', async (req, reply) =>
    reply.status(201).send(await exporter.add(parse(Id, req.params).id)),
  );
  /** Stops an export that is being made, or deletes a finished one with its file. */
  app.delete('/exports/:id', async (req, reply) => {
    await exporter.remove(parse(Id, req.params).id);
    return reply.status(204).send();
  });
  app.get('/exports/:id/file', async (req, reply) => {
    const { download } = parse(z.object({ download: z.string().optional() }), req.query);
    const { file, name, bytes } = await exporter.file(parse(Id, req.params).id);
    reply.header('content-type', 'video/mp4').header('accept-ranges', 'bytes');
    if (download !== undefined) {
      reply.header(
        'content-disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      );
    }
    const range = byteRange(req.headers.range, bytes);
    if (range === 'outside')
      return reply.status(416).header('content-range', `bytes */${bytes}`).send();
    if (range)
      return reply
        .status(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${bytes}`)
        .header('content-length', range.end - range.start + 1)
        .send(createReadStream(file, range));
    return reply.header('content-length', bytes).send(createReadStream(file));
  });
}
