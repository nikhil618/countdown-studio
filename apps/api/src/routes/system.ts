import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  PatchSystemSettings,
  type Backup,
  type Backups,
  type ProblemList,
  type SystemInfo,
  type SystemSettings,
} from '@studio/shared';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { BackupService } from '../lib/backups.js';
import { HttpError, notFound, parse } from '../lib/http.js';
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
const SeenBody = z.object({ ids: z.array(z.string()).max(500).optional() });

/** Studio settings, the problems list, backups and where files live. */
export async function systemRoutes(
  app: FastifyInstance,
  opts: { db: Db; backups: BackupService; config: Config; version: string },
) {
  const { db, backups, config } = opts;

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
