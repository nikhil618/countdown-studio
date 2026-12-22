import { and, desc, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import type { Issue, IssueKind, IssueKnown, IssueList, PromptRepair } from '@studio/shared';
import type { Db } from '../db/index.js';
import { issues, shots } from '../db/schema.js';
import { now } from '../lib/http.js';

/** How long issues are kept. */
const KEEP_DAYS = 90;
const MAX_MESSAGE = 1000;
const MAX_DETAIL = 8000;

export type IssueInput = {
  kind: IssueKind;
  code?: string | null;
  message: string;
  known?: IssueKnown | null;
  projectId?: string | null;
  shotId?: string | null;
  jobId?: string | null;
  podId?: string | null;
  detail?: string | null;
};

/** The message without what differs between repeats: ids, numbers and pages of HTML. */
const shape = (message: string) =>
  message
    .replace(/<!doctype html[\s\S]*/i, '<html>')
    .replace(/\b[a-z]{2,8}_[\w-]{10,}/gi, '#')
    .replace(/\d+(\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

/**
 * Adds to the issue log. The same issue on the same day is one row with a count; a blocked
 * render counts per shot. Never throws: recording a failure must not break the work that hit it.
 */
export function recordIssue(db: Db, p: IssueInput): void {
  try {
    const at = now();
    const day = at.slice(0, 10);
    const fingerprint = [
      p.kind,
      p.code ?? '',
      p.kind === 'render_blocked' || p.kind === 'prompt_repaired' ? (p.shotId ?? '') : '',
      shape(p.message),
    ].join('|');
    const latest = {
      message: p.message.slice(0, MAX_MESSAGE),
      known: p.known ?? null,
      lastAt: at,
      projectId: p.projectId ?? null,
      shotId: p.shotId ?? null,
      jobId: p.jobId ?? null,
      podId: p.podId ?? null,
      detail: p.detail?.slice(0, MAX_DETAIL) ?? null,
    };
    db.insert(issues)
      .values({ day, fingerprint, kind: p.kind, code: p.code ?? null, firstAt: at, ...latest })
      .onConflictDoUpdate({
        target: [issues.day, issues.fingerprint],
        set: { ...latest, count: sql`${issues.count} + 1` },
      })
      .run();
    const cutoff = new Date(Date.parse(at) - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    db.delete(issues).where(lt(issues.day, cutoff)).run();
  } catch {
    // See above.
  }
}

/** The issue log, newest first. `since` keeps issues seen at or after that time. */
export function listIssues(
  db: Db,
  opts: { since?: string; hideKnown?: boolean; limit?: number } = {},
): IssueList {
  const rows = db
    .select()
    .from(issues)
    .where(
      and(
        opts.since ? gte(issues.lastAt, opts.since) : undefined,
        opts.hideKnown ? isNull(issues.known) : undefined,
      ),
    )
    .orderBy(desc(issues.lastAt))
    .limit(opts.limit ?? 200)
    .all();
  return {
    items: rows.map((r): Issue => ({
      day: r.day,
      fingerprint: r.fingerprint,
      kind: r.kind as IssueKind,
      code: r.code,
      message: r.message,
      known: r.known as IssueKnown | null,
      count: r.count,
      first_at: r.firstAt,
      last_at: r.lastAt,
      project_id: r.projectId,
      shot_id: r.shotId,
      job_id: r.jobId,
      pod_id: r.podId,
      detail: r.detail,
    })),
  };
}

type Coded = { code: string; message: string };
const isCoded = (v: unknown): v is Coded =>
  typeof (v as Coded | null)?.code === 'string' && typeof (v as Coded).message === 'string';

/** Records why a shot was refused, one issue per reason. */
export function recordBlocked(db: Db, shotId: string, reasons: Coded[]) {
  const shot = db
    .select({ projectId: shots.projectId })
    .from(shots)
    .where(eq(shots.id, shotId))
    .get();
  for (const r of reasons)
    recordIssue(db, {
      kind: 'render_blocked',
      code: r.code,
      message: r.message,
      shotId,
      projectId: shot?.projectId,
    });
}

const REPAIRED: Record<PromptRepair, string> = {
  OPENING_LINE: 'The opening line was written again to match the shot.',
  TAGS_RENUMBERED: 'Subject and audio tags were renumbered to follow their assets.',
  EXACT_WORDS: 'Exact words were filled in from the library.',
};

/** Records what was put right in a prompt that went to a render. */
export function recordRepairs(
  db: Db,
  job: { jobId: string; shotId: string; projectId: string },
  repairs: PromptRepair[],
) {
  for (const code of repairs)
    recordIssue(db, {
      kind: 'prompt_repaired',
      code,
      message: REPAIRED[code],
      known: 'repaired',
      ...job,
    });
}

/** Records an API request that ended in an error, or the blocked render behind it. */
export function recordFailedRequest(
  db: Db,
  req: { method: string; route: string; shotId?: string },
  status: number,
  detail: unknown,
  stack?: string,
) {
  const reasons = (detail as { problems?: unknown } | null)?.problems;
  if (req.shotId && Array.isArray(reasons) && reasons.length && reasons.every(isCoded)) {
    recordBlocked(db, req.shotId, reasons);
    return;
  }
  const said =
    typeof detail === 'string' ? detail : isCoded(detail) ? detail.message : JSON.stringify(detail);
  recordIssue(db, {
    kind: 'request_failed',
    code: isCoded(detail) ? detail.code : String(status),
    message: `${req.method} ${req.route} answered ${status}: ${said}`,
    shotId: req.shotId,
    detail: stack,
  });
}
