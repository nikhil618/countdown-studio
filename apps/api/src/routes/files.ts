import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { blobs as blobTable } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import type { Previews } from '../lib/previews.js';
import { ATTACH_MIME, PreviewSide, type AttachmentView } from '@studio/shared';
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

/** The part a Range header asks for; undefined means send the whole file. */
export function byteRange(header: string | undefined, size: number) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!m || (!m[1] && !m[2])) return undefined;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[1] && m[2] && Number(m[2]) < start) return undefined;
  return start >= size ? ('outside' as const) : { start, end };
}

/** Sends an MP4, or the part of it a player asks for. */
export function sendClip(req: FastifyRequest, reply: FastifyReply, file: string, bytes: number) {
  reply.header('content-type', 'video/mp4').header('accept-ranges', 'bytes');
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
}

export async function fileRoutes(
  app: FastifyInstance,
  opts: { db: Db; blobs: BlobStore; previews: Previews },
) {
  const KEEP = 'public, max-age=31536000, immutable';
  const Sha = z.object({ sha: z.string().regex(/^[0-9a-f]{64}$/) });
  // Files are content-addressed, so a URL's bytes never change and can be cached forever.
  app.get('/files/:sha', async (req, reply) => {
    const { sha } = parse(Sha, req.params);
    const b = opts.db.select().from(blobTable).where(eq(blobTable.sha256, sha)).get();
    if (!b) throw notFound('File');
    reply
      .header('content-type', b.mime)
      .header('accept-ranges', 'bytes')
      .header('cache-control', KEEP);
    // Browsers ask for parts of a clip; without them the player can't jump to a time.
    const range = byteRange(req.headers.range, b.bytes);
    if (range === 'outside') {
      return reply.status(416).header('content-range', `bytes */${b.bytes}`).send();
    }
    if (range) {
      return reply
        .status(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${b.bytes}`)
        .header('content-length', range.end - range.start + 1)
        .send(opts.blobs.read(sha, range));
    }
    return reply.header('content-length', b.bytes).send(opts.blobs.read(sha));
  });

  /** A small copy of a picture for thumbnails, or the picture itself when it is small already. */
  app.get('/files/:sha/preview', async (req, reply) => {
    const { sha } = parse(Sha, req.params);
    const { side } = parse(z.object({ side: PreviewSide }), req.query);
    const b = opts.db.select().from(blobTable).where(eq(blobTable.sha256, sha)).get();
    if (!b?.mime.startsWith('image/')) throw notFound('Picture');
    const small = await opts.previews.get({ ...b, file: opts.blobs.pathOf(sha) }, side);
    if (small)
      return reply
        .header('content-type', small.mime)
        .header('cache-control', KEEP)
        .send(createReadStream(small.file));
    // Not kept for good: if the copy only failed this time, a later visit gets it.
    return reply
      .header('content-type', b.mime)
      .header('content-length', b.bytes)
      .header('cache-control', 'public, max-age=3600')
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
