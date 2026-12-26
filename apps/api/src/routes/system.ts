import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import { z } from 'zod';
import {
  CleanupAge,
  CleanupBody,
  PageErrorBody,
  PatchSystemSettings,
  type Backup,
  type Backups,
  type Cleanup,
  type CleanupResult,
  type IssueList,
  type ProblemList,
  type SystemInfo,
  type SystemSettings,
} from '@studio/shared';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { BlobStore } from '../lib/blobs.js';
import type { BackupService } from '../lib/backups.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { cleanUp, getCleanup } from '../store/cleanup.js';
import { listIssues, recordIssue } from '../store/issues.js';
import {
  deleteProblems,
  getSystemSettings,
  listProblems,
  markProblemsSeen,
  setSystemSettings,
} from '../store/system.js';

const ProblemsQuery = z.object({
  unseen: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  project_id: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const IssuesQuery = z.object({
  since: z.iso.datetime().optional(),
  hide_known: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});
const SeenBody = z.object({ ids: z.array(z.string()).max(500).optional() });

/** Studio settings, the problems list, backups and where files live. */
export async function systemRoutes(
  app: FastifyInstance,
  opts: { db: Db; blobs: BlobStore; backups: BackupService; config: Config; version: string },
) {
  const { db, blobs, backups, config } = opts;

  app.get('/system', async (): Promise<SystemInfo> => ({
    data_dir: config.dataDir,
    log_dir: config.logDir,
    version: opts.version,
  }));

  app.get('/settings/system', async (): Promise<SystemSettings> => getSystemSettings(db));
  app.put('/settings/system', async (req): Promise<SystemSettings> =>
    setSystemSettings(db, parse(PatchSystemSettings, req.body)),
  );

  app.get('/problems', async (req): Promise<ProblemList> => {
    const q = parse(ProblemsQuery, req.query);
    return listProblems(db, { unseen: q.unseen, projectId: q.project_id, limit: q.limit });
  });
  app.post('/problems/seen', async (req) => {
    const b = parse(SeenBody, req.body);
    return { marked: markProblemsSeen(db, b.ids) };
  });
  // Clears problems: the ones named, or all of them when no ids are given.
  app.post('/problems/delete', async (req) => {
    const b = parse(SeenBody, req.body ?? {});
    return { deleted: deleteProblems(db, b.ids) };
  });
  app.delete('/problems/:id', async (req, reply) => {
    const { id } = parse(z.object({ id: z.string() }), req.params);
    if (!deleteProblems(db, [id])) throw notFound('Problem');
    return reply.status(204).send();
  });

  // The issue log: problems plus blocked renders, failed requests and page errors, kept 90 days.
  app.get('/issues', async (req): Promise<IssueList> => {
    const q = parse(IssuesQuery, req.query);
    return listIssues(db, { since: q.since, hideKnown: q.hide_known, limit: q.limit });
  });
  app.post('/issues/page', async (req, reply) => {
    const b = parse(PageErrorBody, req.body);
    recordIssue(db, {
      kind: 'page_crash',
      code: b.path,
      message: b.message,
      detail: b.stack,
    });
    return reply.status(204).send();
  });

  // Old takes, unused build pictures and files nothing uses: how much there is, then deleting it.
  app.get('/cleanup', async (req): Promise<Cleanup> => {
    const q = parse(z.object({ older_than_days: CleanupAge }), req.query);
    return getCleanup(db, blobs, q.older_than_days);
  });
  app.post('/cleanup', async (req): Promise<CleanupResult> => {
    const out = cleanUp(
      db,
      blobs,
      path.join(config.dataDir, 'cache'),
      parse(CleanupBody, req.body),
    );
    req.log.info(out, 'cleaned up');
    return out;
  });

  app.get('/backups', async (): Promise<Backups> => ({
    dir: backups.dir,
    items: backups.list(),
    ...backups.schedule(),
  }));
  app.post('/backups', async (_req, reply): Promise<Backup> => {
    try {
      const b = await backups.run('manual');
      reply.status(201);
      return b;
    } catch (e) {
      throw new HttpError(500, {
        code: 'BACKUP_FAILED',
        message: `The backup failed: ${(e as Error).message}`,
      });
    }
  });
}
