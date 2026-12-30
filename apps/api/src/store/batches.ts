import { and, asc, desc, eq, isNotNull, ne, or } from 'drizzle-orm';
import {
  ACTIVE_JOB_STATUSES,
  type Batch,
  type BatchCounts,
  type BatchState,
  type Costs,
  type CostRow,
  type JobStatus,
  type Preflight,
  type ProjectBatches,
  type StageBody,
  type StageResult,
  type Tokens,
  StageBody as StageSchema,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { batches, jobs, llmCalls, projects } from '../db/schema.js';
import { recordBlocked } from './issues.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import {
  createShotJob,
  finishJob,
  jobDtos,
  jobRow,
  preflight,
  refreshShotStatus,
  replaceLost,
} from './jobs.js';
import { renderOrder } from './joins.js';
import { shotDtos } from './shots.js';

type BatchRow = typeof batches.$inferSelect;

function projectRow(db: Db, id: string) {
  const p = db.select().from(projects).where(eq(projects.id, id)).get();
  if (!p) throw notFound('Project');
  return p;
}

function counts(rows: { status: string; renderStartedAt: string | null }[]): BatchCounts {
  const statuses = rows.map((r) => r.status);
  const n = (...s: JobStatus[]) => statuses.filter((x) => s.includes(x as JobStatus)).length;
  // Sent to a pod but waiting behind another render there counts as waiting.
  const behind = rows.filter((r) => r.status === 'running' && !r.renderStartedAt).length;
  return {
    staged: n('staged'),
    waiting: n('queued') + behind,
    rendering: n('uploading', 'running', 'downloading') - behind,
    done: n('succeeded'),
    failed: n('failed'),
    lost: n('lost'),
    canceled: n('canceled'),
  };
}

/** A sent batch is done once nothing in it is waiting, on a pod, or lost. */
function stateOf(r: BatchRow, statuses: string[]): BatchState {
  if (r.state === 'draft') return 'draft';
  const open = statuses.some((s) => ACTIVE_JOB_STATUSES.includes(s as JobStatus));
  return open ? (r.state as BatchState) : 'done';
}

function batchDto(db: Db, r: BatchRow): Batch {
  const rows = db
    .select()
    .from(jobs)
    .where(eq(jobs.batchId, r.id))
    .orderBy(asc(jobs.createdAt))
    .all();
  const statuses = rows.map((j) => j.status);
  return {
    id: r.id,
    project_id: r.projectId,
    number: r.number,
    state: stateOf(r, statuses),
    counts: counts(rows),
    jobs: jobDtos(db, rows),
    created_at: r.createdAt,
    sent_at: r.sentAt ?? null,
  };
}

function draftRow(db: Db, projectId: string): BatchRow | undefined {
  return db
    .select()
    .from(batches)
    .where(and(eq(batches.projectId, projectId), eq(batches.state, 'draft')))
    .get();
}

function currentRow(db: Db, projectId: string): BatchRow | undefined {
  return db
    .select()
    .from(batches)
    .where(and(eq(batches.projectId, projectId), ne(batches.state, 'draft')))
    .orderBy(desc(batches.number))
    .get();
}

export function projectBatches(db: Db, projectId: string): ProjectBatches {
  projectRow(db, projectId);
  const d = draftRow(db, projectId);
  const c = currentRow(db, projectId);
  return { draft: d ? batchDto(db, d) : null, current: c ? batchDto(db, c) : null };
}

function openDraft(db: Db, projectId: string): BatchRow {
  const d = draftRow(db, projectId);
  if (d) return d;
  const last = db
    .select({ number: batches.number })
    .from(batches)
    .where(eq(batches.projectId, projectId))
    .orderBy(desc(batches.number))
    .get();
  const row = {
    id: newId('batch'),
    projectId,
    number: (last?.number ?? 0) + 1,
    state: 'draft',
    createdAt: now(),
    sentAt: null,
    stoppedAt: null,
  };
  db.insert(batches).values(row).run();
  return row;
}

/**
 * Stages shots into the project's draft batch (made if there is none). Each shot runs
 * preflight first; shots that fail it, or are already staged, are left out and reported.
 */
export function stageShots(db: Db, projectId: string, input: StageBody): StageResult {
  const b = StageSchema.parse(input);
  projectRow(db, projectId);
  const all = shotDtos(db, projectId);
  let ids: string[];
  if (b.shot_ids) {
    const known = new Set(all.map((s) => s.id));
    const bad = b.shot_ids.filter((id) => !known.has(id));
    if (bad.length)
      throw badRequest({
        code: 'UNKNOWN_SHOT',
        message: `Not shots of this project: ${bad.join(', ')}`,
      });
    ids = [...new Set(b.shot_ids)];
  } else {
    ids = all.map((s) => s.id);
  }
  if (ids.length === 0)
    throw badRequest({ code: 'NO_SHOTS', message: 'There are no shots to stage.' });

  const draft = openDraft(db, projectId);
  /** Staged jobs by shot. A joined shot is made from the take of the one staged with it. */
  const staged = new Map(
    db
      .select({ shotId: jobs.shotId, id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.batchId, draft.id), eq(jobs.status, 'staged')))
      .all()
      .map((r) => [r.shotId!, r.id]),
  );
  const skipped: Preflight[] = [];
  const opts = { workflow_id: b.workflow_id, size: b.size };
  for (const { id } of renderOrder(all, ids)) {
    const pf = preflight(db, id, opts, staged);
    if (staged.has(id)) {
      skipped.push({
        ...pf,
        ok: false,
        problems: [{ code: 'ALREADY_STAGED', message: 'Already in this batch.' }],
      });
      continue;
    }
    if (!pf.ok) {
      // Staging a whole storyboard passes over shots still waiting for a prompt; not an issue.
      const issues = pf.problems.filter((p) => p.code !== 'NO_PROMPT');
      recordBlocked(db, id, issues);
      skipped.push(pf);
      continue;
    }
    const job = createShotJob(db, id, opts, {
      ...{ status: 'staged', batchId: draft.id, pending: staged },
    });
    staged.set(id, job.id);
  }
  return { batch: batchDto(db, draftRow(db, projectId)!), skipped };
}

/** Sends the draft batch to the pods: every staged shot joins the queue. */
export function sendBatch(db: Db, projectId: string): Batch {
  projectRow(db, projectId);
  const d = draftRow(db, projectId);
  const staged = d
    ? db
        .select()
        .from(jobs)
        .where(and(eq(jobs.batchId, d.id), eq(jobs.status, 'staged')))
        .all()
    : [];
  if (!d || staged.length === 0) {
    throw conflict({ code: 'NOTHING_STAGED', message: 'Stage some shots first.' });
  }
  db.transaction((tx) => {
    tx.update(batches).set({ state: 'running', sentAt: now() }).where(eq(batches.id, d.id)).run();
    tx.update(jobs)
      .set({ status: 'queued', createdAt: now() })
      .where(and(eq(jobs.batchId, d.id), eq(jobs.status, 'staged')))
      .run();
  });
  for (const j of staged) {
    refreshShotStatus(db, j.shotId!);
    replaceLost(db, j.id);
  }
  return batchDto(db, db.select().from(batches).where(eq(batches.id, d.id)).get()!);
}

function sentRow(db: Db, projectId: string): BatchRow {
  projectRow(db, projectId);
  const c = currentRow(db, projectId);
  if (!c) throw conflict({ code: 'NO_BATCH', message: 'No batch has been sent yet.' });
  return c;
}

/** Holds what hasn't started; renders already on pods finish. */
export function stopBatch(db: Db, projectId: string): Batch {
  const c = sentRow(db, projectId);
  db.update(batches).set({ state: 'stopped', stoppedAt: now() }).where(eq(batches.id, c.id)).run();
  return batchDto(db, { ...c, state: 'stopped' });
}

/** Keep going after a stop. */
export function resumeBatch(db: Db, projectId: string): Batch {
  const c = sentRow(db, projectId);
  db.update(batches).set({ state: 'running', stoppedAt: null }).where(eq(batches.id, c.id)).run();
  return batchDto(db, { ...c, state: 'running' });
}

/** Ids of batches that are stopped: their waiting jobs stay put. */
export function stoppedBatchIds(db: Db): Set<string> {
  return new Set(
    db
      .select({ id: batches.id })
      .from(batches)
      .where(eq(batches.state, 'stopped'))
      .all()
      .map((r) => r.id),
  );
}

/** Takes a staged job out of the draft batch. */
export function unstageJob(db: Db, projectId: string, jobId: string) {
  const r = jobRow(db, jobId);
  if (r.projectId !== projectId) throw notFound('Job');
  if (r.status !== 'staged') {
    throw conflict({
      code: 'NOT_STAGED',
      message: 'That render was already sent. Cancel it instead.',
    });
  }
  finishJob(db, jobId, 'canceled');
}

// ---------- Costs ----------

const noTokens = (): Tokens => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 });
function addTokens(t: Tokens, r: typeof llmCalls.$inferSelect) {
  t.input += r.inputTokens;
  t.output += r.outputTokens;
  t.cache_read += r.cacheReadTokens;
  t.cache_write += r.cacheWriteTokens;
  t.total += r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/**
 * GPU time, dollars and Director tokens per shot. With a batch, only that batch's renders
 * count toward GPU time (tokens are always the shot's whole history).
 */
export function projectCosts(db: Db, projectId: string, batchId?: string): Costs {
  projectRow(db, projectId);
  const list = shotDtos(db, projectId);
  const jobRows = db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.projectId, projectId),
        // An upscale costs too, and counts with the shot whose take it is of.
        or(and(eq(jobs.kind, 'shot_video'), isNotNull(jobs.shotId)), eq(jobs.kind, 'upscale')),
        batchId ? eq(jobs.batchId, batchId) : undefined,
      ),
    )
    .orderBy(asc(jobs.createdAt))
    .all();
  const dtos = jobDtos(db, jobRows);
  const calls = db.select().from(llmCalls).where(eq(llmCalls.projectId, projectId)).all();
  const other = noTokens();
  const byShot = new Map<string, Tokens>();
  for (const c of calls) {
    if (c.shotId) {
      const t = byShot.get(c.shotId) ?? noTokens();
      addTokens(t, c);
      byShot.set(c.shotId, t);
    } else addTokens(other, c);
  }
  const rows: CostRow[] = [];
  for (const s of list) {
    const mine = dtos.filter((j) => j.shot_id === s.id);
    const tokens = byShot.get(s.id) ?? noTokens();
    if (batchId && mine.length === 0) continue;
    if (!batchId && mine.length === 0 && tokens.total === 0) continue;
    const priced = mine.filter((j) => j.cost !== null);
    const last = mine.filter((j) => j.kind === 'shot_video').at(-1);
    rows.push({
      shot_id: s.id,
      code: s.code,
      title: s.title,
      takes: mine.filter((j) => j.status === 'succeeded' && j.kind === 'shot_video').length,
      failed: mine.filter((j) => j.status === 'failed' || j.status === 'lost').length,
      gpu_seconds: round(
        mine.reduce((n, j) => n + (j.gpu_seconds ?? 0), 0),
        1,
      ),
      dollars: priced.length
        ? round(
            priced.reduce((n, j) => n + j.cost!, 0),
            4,
          )
        : null,
      tokens,
      last: last
        ? {
            job_id: last.id,
            status: last.status,
            pod_name: last.pod_name,
            seed: last.seed,
            workflow_version: last.workflow_version,
          }
        : null,
    });
  }
  const tokens = noTokens();
  for (const t of [...rows.map((r) => r.tokens), ...(batchId ? [] : [other])]) {
    tokens.input += t.input;
    tokens.output += t.output;
    tokens.cache_read += t.cache_read;
    tokens.cache_write += t.cache_write;
    tokens.total += t.total;
  }
  const priced = rows.filter((r) => r.dollars !== null);
  return {
    rows,
    other_tokens: other,
    total: {
      takes: rows.reduce((n, r) => n + r.takes, 0),
      gpu_seconds: round(
        rows.reduce((n, r) => n + r.gpu_seconds, 0),
        1,
      ),
      dollars: priced.length
        ? round(
            priced.reduce((n, r) => n + r.dollars!, 0),
            4,
          )
        : null,
      tokens,
    },
  };
}
