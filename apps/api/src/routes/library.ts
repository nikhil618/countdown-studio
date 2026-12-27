import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AssetKind, CombineTagBody, PatchAssetBody, Tag } from '@studio/shared';
import type { Db } from '../db/index.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest, HttpError, parse } from '../lib/http.js';
import {
  addVersion,
  combineTag,
  deleteAsset,
  getAsset,
  importAsset,
  listAssets,
  listTags,
  patchAsset,
  type StoredFile,
} from '../store/library.js';

const IMAGE = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const AUDIO = [
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/flac',
  'audio/ogg',
  'audio/mp4',
  'audio/x-m4a',
];

export function allowedMime(kind: AssetKind, mime: string): boolean {
  return kind === 'voice' || kind === 'music' ? AUDIO.includes(mime) : IMAGE.includes(mime);
}

const KindParam = z.object({ kind: AssetKind, id: z.string() });

/**
 * Reads a multipart upload whose text fields come BEFORE the file, stores the file and
 * returns it with the fields.
 */
async function readUpload(
  req: FastifyRequest,
  blobs: BlobStore,
  kindOf: (fields: Record<string, string>) => AssetKind,
) {
  if (!req.isMultipart()) throw badRequest('Send multipart/form-data with a file');
  const part = await req.file();
  if (!part) throw badRequest('No file in the upload');
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(part.fields)) {
    const f = Array.isArray(v) ? v[0] : v;
    if (f && f.type === 'field') fields[k] = String(f.value);
  }
  const kind = kindOf(fields);
  if (kind === 'storyboard')
    throw badRequest('Storyboards are made by merging the panels of a shot');
  if (!allowedMime(kind, part.mimetype)) {
    part.file.resume();
    throw new HttpError(
      415,
      kind === 'voice' || kind === 'music'
        ? `${kind === 'voice' ? 'Voices' : 'Music'} must be WAV, MP3, FLAC, OGG or M4A`
        : 'Images must be PNG, JPEG, WEBP or GIF',
    );
  }
  const { sha256, bytes } = await blobs.put(part.file);
  if (part.file.truncated) throw new HttpError(413, 'File too large');
  if (bytes === 0) throw badRequest('The file is empty');
  const file: StoredFile = {
    sha256,
    bytes,
    mime: part.mimetype,
    filename: part.filename || 'upload',
  };
  return { fields, file };
}

export async function libraryRoutes(app: FastifyInstance, opts: { db: Db; blobs: BlobStore }) {
  const { db, blobs } = opts;

  app.get('/library', async (req) => {
    const q = parse(
      z.object({ kind: AssetKind.optional(), project_id: z.string().optional() }),
      req.query,
    );
    return listAssets(db, { kind: q.kind, projectId: q.project_id });
  });

  app.post('/library/import', async (req, reply) => {
    const { fields, file } = await readUpload(req, blobs, (f) => parse(AssetKind, f.kind));
    const meta = parse(
      z.object({
        kind: AssetKind,
        name: z.string().trim().min(1).max(200).optional(),
        notes: z.string().max(10_000).default(''),
        project_id: z.string().optional(),
        /** Comma-separated. */
        tags: z
          .string()
          .default('')
          .transform((s) => s.split(',').filter((t) => t.trim()))
          .pipe(z.array(Tag).max(20)),
      }),
      fields,
    );
    const name = meta.name ?? file.filename.replace(/\.[^.]+$/, '');
    const result = importAsset(db, {
      kind: meta.kind,
      name,
      notes: meta.notes,
      tags: meta.tags,
      projectId: meta.project_id,
      file,
    });
    return reply.status(result.deduplicated ? 200 : 201).send(result);
  });

  app.get('/library/tags', async () => listTags(db));
  app.post('/library/combine', async (req, reply) =>
    reply.status(201).send(combineTag(db, parse(CombineTagBody, req.body))),
  );

  app.get('/library/:kind/:id', async (req) => {
    const p = parse(KindParam, req.params);
    return getAsset(db, p.id, p.kind);
  });

  app.patch('/library/:kind/:id', async (req) => {
    const p = parse(KindParam, req.params);
    return patchAsset(db, p.id, p.kind, parse(PatchAssetBody, req.body));
  });

  app.delete('/library/:kind/:id', async (req, reply) => {
    const p = parse(KindParam, req.params);
    deleteAsset(db, p.id, p.kind);
    return reply.status(204).send();
  });

  app.get('/library/:kind/:id/versions', async (req) => {
    const p = parse(KindParam, req.params);
    return getAsset(db, p.id, p.kind).versions;
  });

  app.post('/library/:kind/:id/versions', async (req, reply) => {
    const p = parse(KindParam, req.params);
    getAsset(db, p.id, p.kind);
    const { file } = await readUpload(req, blobs, () => p.kind);
    const result = addVersion(db, p.id, p.kind, file);
    return reply.status(result.deduplicated ? 200 : 201).send(result);
  });
}
