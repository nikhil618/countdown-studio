import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { blobs as blobTable } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { ATTACH_MIME, type AttachmentView } from '@studio/shared';
import { badRequest, HttpError, notFound, now, parse } from '../lib/http.js';

/** Biggest file sent with a chat message. The model's own request limit is about 32 MB. */
const MAX_ATTACHMENT = 20 * 1024 * 1024;
const BY_EXT: Record<string, (typeof ATTACH_MIME)[number]> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};

/** The file's type, from what the browser said or else its extension. */
export function attachMime(mime: string, filename: string) {
  const m = mime.split(';')[0]!.trim().toLowerCase();
  if ((ATTACH_MIME as readonly string[]).includes(m)) return m as (typeof ATTACH_MIME)[number];
  return BY_EXT[filename.split('.').pop()?.toLowerCase() ?? ''];
}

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

  /** Stores a file to send with a Director or asset builder message. */
  app.post('/attachments', async (req, reply) => {
    if (!req.isMultipart()) throw badRequest('Send multipart/form-data with a file');
    const part = await req.file();
    if (!part) throw badRequest('No file in the upload');
    const name = (part.filename || 'file').slice(0, 200);
    const mime = attachMime(part.mimetype, name);
    if (!mime) {
      part.file.resume();
      throw new HttpError(415, 'Attach pictures (PNG, JPEG, WEBP, GIF), PDFs or text files.');
    }
    const { sha256, bytes } = await opts.blobs.put(part.file);
    if (part.file.truncated) throw new HttpError(413, 'File too large');
    if (bytes === 0) throw badRequest('The file is empty');
    if (bytes > MAX_ATTACHMENT) throw new HttpError(413, 'Attachments can be up to 20 MB.');
    opts.db
      .insert(blobTable)
      .values({ sha256, mime, bytes, createdAt: now() })
      .onConflictDoNothing()
      .run();
    const out: AttachmentView = { sha256, name, mime, bytes, url: `/api/files/${sha256}` };
    return reply.status(201).send(out);
  });
}
