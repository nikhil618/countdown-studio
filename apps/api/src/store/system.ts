import { and, desc, eq, inArray, isNull, lt } from 'drizzle-orm';
import {
  SystemSettings,
  type IssueKnown,
  type PatchSystemSettings,
  type Problem,
  type ProblemKind,
  type ProblemList,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { problems, settings } from '../db/schema.js';
import { shotCodes } from './codes.js';
import { newId } from '../lib/ids.js';
import { recordIssue } from './issues.js';
import { now } from '../lib/http.js';

const KEY = 'system';

export function getSystemSettings(db: Db): SystemSettings {
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  return SystemSettings.parse(row?.value ?? {});
}

export function setSystemSettings(db: Db, patch: PatchSystemSettings): SystemSettings {
  const next = SystemSettings.parse({ ...getSystemSettings(db), ...patch });
  db.insert(settings)
    .values({ key: KEY, value: next })
    .onConflictDoUpdate({ target: settings.key, set: { value: next } })
    .run();
  return next;
}

/** Problems kept; older ones are dropped as new ones come in. */
const KEEP_PROBLEMS = 500;

type ProblemInput = {
  kind: ProblemKind;
  message: string;
  jobId?: string | null;
  podId?: string | null;
  projectId?: string | null;
  shotId?: string | null;
  /** Set when it clears up by itself, so the issue log can leave it out. */
  known?: IssueKnown;
};

/** Records a background failure for the app's problems list and the issue log. Never throws. */
export function recordProblem(db: Db, p: ProblemInput): void {
  recordIssue(db, p);
  try {
    db.insert(problems)
      .values({
        id: newId('prob'),
        at: now(),
        kind: p.kind,
        message: p.message,
        jobId: p.jobId ?? null,
        podId: p.podId ?? null,
        projectId: p.projectId ?? null,
        shotId: p.shotId ?? null,
      })
      .run();
    const cutoff = db
      .select({ at: problems.at })
      .from(problems)
      .orderBy(desc(problems.at))
      .limit(1)
      .offset(KEEP_PROBLEMS)
      .get();
    if (cutoff) db.delete(problems).where(lt(problems.at, cutoff.at)).run();
  } catch {
    // A failure to record a failure must not break the work that hit it.
  }
}

export function listProblems(
  db: Db,
  opts: { unseen?: boolean; projectId?: string; limit?: number } = {},
): ProblemList {
  const where = and(
    opts.unseen ? isNull(problems.seenAt) : undefined,
    opts.projectId ? eq(problems.projectId, opts.projectId) : undefined,
  );
  const rows = db
    .select()
    .from(problems)
    .where(where)
    .orderBy(desc(problems.at))
    .limit(opts.limit ?? 100)
    .all();
  const unseen = db
    .select({ id: problems.id })
    .from(problems)
    .where(isNull(problems.seenAt))
    .all().length;
  const codes = shotCodes(db, [
    ...new Set(rows.flatMap((p) => (p.projectId ? [p.projectId] : []))),
  ]);
  return {
    items: rows.map((p) => toProblem(p, p.shotId ? (codes.get(p.shotId) ?? null) : null)),
    unseen,
  };
}

/** Marks problems as seen: the ones named, or all of them. */
export function markProblemsSeen(db: Db, ids?: string[]): number {
  const r = db
    .update(problems)
    .set({ seenAt: now() })
    .where(and(isNull(problems.seenAt), ids ? inArray(problems.id, ids) : undefined))
    .run();
  return r.changes;
}

/** Deletes problems: the ones named, or all of them. */
export function deleteProblems(db: Db, ids?: string[]): number {
  return db
    .delete(problems)
    .where(ids ? inArray(problems.id, ids) : undefined)
    .run().changes;
}

export function toProblem(p: typeof problems.$inferSelect, shotCode: string | null): Problem {
  return {
    id: p.id,
    at: p.at,
    kind: p.kind as ProblemKind,
    message: p.message,
    job_id: p.jobId,
    pod_id: p.podId,
    project_id: p.projectId,
    shot_id: p.shotId,
    shot_code: shotCode,
    seen: p.seenAt !== null,
  };
}
