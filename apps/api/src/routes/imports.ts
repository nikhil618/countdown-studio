import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ImportContent,
  ImportStoryBody,
  importFileType,
  importSkip,
  StartImportBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { sortImport } from '../import/sort.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest, HttpError, parse } from '../lib/http.js';
import type { Previews } from '../lib/previews.js';
import type { ClientFactory } from '../llm/settings.js';
import {
  createFromImport,
  deleteImport,
  editImport,
  getImport,
  listImports,
  setImportStory,
  startImport,
} from '../store/imports.js';
import { ensureBlob } from '../store/library.js';

const Id = z.object({ id: z.string() });
/** A draft holds the whole story and shot list. */
const BIG = { bodyLimit: 32 * 1024 * 1024 };

/** Bringing in a project made outside the studio: upload its files, review, then create it. */
export async function importRoutes(
  app: FastifyInstance,
  opts: { db: Db; blobs: BlobStore; previews: Previews; llm: ClientFactory },
) {
  const { db, blobs } = opts;

  app.post('/imports/files', async (req, reply) => {
    if (!req.isMultipart()) throw badRequest('Send multipart/form-data with a file');
    const part = await req.file();
    if (!part) throw badRequest('No file in the upload');
    const type = importFileType(part.filename);
    if (!type) {
      part.file.resume();
      throw new HttpError(415, importSkip(part.filename, 1));
    }
    const { sha256, bytes } = await blobs.put(part.file);
    if (part.file.truncated) throw new HttpError(413, 'File too large');
    if (bytes === 0) throw badRequest('The file is empty');
    ensureBlob(db, { sha256, bytes, mime: type.mime, filename: part.filename });
    return reply.status(201).send({ sha256, bytes });
  });

  app.get('/imports', async () => listImports(db));
  app.post('/imports', BIG, async (req, reply) =>
    reply.status(201).send(await startImport(db, blobs, parse(StartImportBody, req.body))),
  );
  app.get('/imports/:id', async (req) => getImport(db, parse(Id, req.params).id));
  app.put('/imports/:id', BIG, async (req) =>
    editImport(db, parse(Id, req.params).id, parse(ImportContent, req.body)),
  );
  app.delete('/imports/:id', async (req, reply) => {
    deleteImport(db, parse(Id, req.params).id);
    return reply.status(204).send();
  });
  app.put('/imports/:id/story', async (req) =>
    setImportStory(db, blobs, parse(Id, req.params).id, parse(ImportStoryBody, req.body).path),
  );
  app.post('/imports/:id/sort', async (req) => sortImport(opts, parse(Id, req.params).id));
  app.post('/imports/:id/create', async (req, reply) =>
    reply.status(201).send(createFromImport(db, parse(Id, req.params).id)),
  );
}
