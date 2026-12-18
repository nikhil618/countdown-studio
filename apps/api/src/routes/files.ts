import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { blobs as blobTable } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { notFound, parse } from '../lib/http.js';

export async function fileRoutes(app: FastifyInstance, opts: { db: Db; blobs: BlobStore }) {
  // Files are content-addressed, so a URL's bytes never change and can be cached forever.
  app.get('/files/:sha', async (req, reply) => {
    const { sha } = parse(z.object({ sha: z.string().regex(/^[0-9a-f]{64}$/) }), req.params);
    const b = opts.db.select().from(blobTable).where(eq(blobTable.sha256, sha)).get();
    if (!b) throw notFound('File');
    return reply
      .header('content-type', b.mime)
      .header('content-length', b.bytes)
      .header('cache-control', 'public, max-age=31536000, immutable')
      .send(opts.blobs.read(sha));
  });
}
