import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ExportBody, Trim, UpscaleBody } from '@studio/shared';
import type { Db } from '../db/index.js';
import type { BlobStore } from '../lib/blobs.js';
import { parse } from '../lib/http.js';
import { sendClip } from './files.js';
import type { Dispatcher } from '../render/dispatcher.js';
import type { FilmExporter } from '../render/exporter.js';
import { activeUpscales, cutLatest, getFilm, setTrim, upscaleFilm } from '../store/film.js';

const Id = z.object({ id: z.string() });

export async function filmRoutes(
  app: FastifyInstance,
  opts: { db: Db; blobs: BlobStore; exporter: FilmExporter; dispatcher: Dispatcher },
) {
  const { db, blobs, exporter, dispatcher } = opts;
  /** Every shot in order with the clip it plays, and how many takes it took to get here. */
  app.get('/projects/:id/film', async (req) => getFilm(db, blobs, parse(Id, req.params).id));
  /** Puts the newest take of every shot in the cut. */
  app.post('/projects/:id/cut/latest', async (req) =>
    cutLatest(db, blobs, parse(Id, req.params).id),
  );
  app.put('/jobs/:id/trim', async (req) =>
    setTrim(db, blobs, parse(Id, req.params).id, parse(Trim, req.body)),
  );

  /** Upscales every clip the film plays that isn't full HD yet. */
  app.post('/projects/:id/upscale', async (req, reply) => {
    const list = await upscaleFilm(
      db,
      blobs,
      parse(Id, req.params).id,
      parse(UpscaleBody, req.body ?? {}),
    );
    void dispatcher.tick();
    return reply.status(202).send(list);
  });
  /** Stops the upscales that haven't finished. The finished ones stay. */
  app.delete('/projects/:id/upscale', async (req, reply) => {
    const { id } = parse(Id, req.params);
    // Newest first: the ones that wait for another are stopped before it.
    for (const job of activeUpscales(db, id).reverse()) await dispatcher.cancel(job);
    return reply.status(204).send();
  });

  app.get('/projects/:id/exports', async (req) => exporter.list(parse(Id, req.params).id));
  app.post('/projects/:id/exports', async (req, reply) =>
    reply
      .status(201)
      .send(await exporter.add(parse(Id, req.params).id, parse(ExportBody, req.body ?? {}))),
  );
  /** Stops an export that is being made, or deletes a finished one with its file. */
  app.delete('/exports/:id', async (req, reply) => {
    await exporter.remove(parse(Id, req.params).id);
    return reply.status(204).send();
  });
  app.get('/exports/:id/file', async (req, reply) => {
    const { download } = parse(z.object({ download: z.string().optional() }), req.query);
    const { file, name, bytes } = await exporter.file(parse(Id, req.params).id);
    if (download !== undefined) {
      reply.header(
        'content-disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      );
    }
    return sendClip(req, reply, file, bytes);
  });
}
