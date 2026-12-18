import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  ON_POD_STATUSES,
  type CreatePodBody,
  type PatchPodBody,
  type Pod,
  type PodState,
  type WorkflowCheck,
  CreatePodBody as CreatePodSchema,
} from '@studio/shared';
import { ComfyClient, ComfyError, type PodAuth } from '../comfy/client.js';
import { checkWorkflowOnPod } from '../comfy/check.js';
import { readSecret } from '../config.js';
import { recordProblem } from './system.js';
import type { Db } from '../db/index.js';
import { jobs, podFiles, pods } from '../db/schema.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { loadWorkflow, listWorkflowRows } from './workflows.js';

export type PodRow = typeof pods.$inferSelect;

function activeCounts(db: Db): Map<string, number> {
  const rows = db
    .select({ podId: jobs.podId, n: sql<number>`count(*)` })
    .from(jobs)
    .where(inArray(jobs.status, ON_POD_STATUSES))
    .groupBy(jobs.podId)
    .all();
  return new Map(rows.filter((r) => r.podId).map((r) => [r.podId!, r.n]));
}

function fileCounts(db: Db): Map<string, number> {
  const rows = db
    .select({ podId: podFiles.podId, n: sql<number>`count(*)` })
    .from(podFiles)
    .groupBy(podFiles.podId)
    .all();
  return new Map(rows.map((r) => [r.podId, r.n]));
}

/** The name a file already has on the pod, if it was uploaded there before. */
export function cachedPodFile(db: Db, podId: string, sha256: string): string | undefined {
  return db
    .select({ name: podFiles.name })
    .from(podFiles)
    .where(and(eq(podFiles.podId, podId), eq(podFiles.sha256, sha256)))
    .get()?.name;
}

export function rememberPodFile(db: Db, podId: string, sha256: string, name: string) {
  db.insert(podFiles)
    .values({ podId, sha256, name, uploadedAt: now() })
    .onConflictDoUpdate({ target: [podFiles.podId, podFiles.sha256], set: { name } })
    .run();
}

/** Forget what was uploaded: the pod may have restarted with an empty disk. */
export function forgetPodFiles(db: Db, podId: string) {
  db.delete(podFiles).where(eq(podFiles.podId, podId)).run();
}

function secretFor(r: PodRow): string | undefined {
  return r.passwordEnv ? readSecret(r.passwordEnv) : undefined;
}

function toDto(r: PodRow, active: number, files: number): Pod {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    auth: r.auth as Pod['auth'],
    username: r.username,
    password_env: r.passwordEnv,
    password_set: Boolean(secretFor(r)),
    max_concurrent: r.maxConcurrent,
    hourly_rate: r.hourlyRate ?? null,
    state: r.state as PodState,
    last_error: r.lastError ?? null,
    last_checked_at: r.lastCheckedAt ?? null,
    gpu: r.gpu ?? null,
    active_jobs: active,
    checks: (r.checks as WorkflowCheck[] | null) ?? null,
    files_cached: files,
    down_since: r.downSince ?? null,
    created_at: r.createdAt,
  };
}

export function podRow(db: Db, id: string): PodRow {
  const r = db.select().from(pods).where(eq(pods.id, id)).get();
  if (!r) throw notFound('Pod');
  return r;
}

export function listPods(db: Db): Pod[] {
  const counts = activeCounts(db);
  const files = fileCounts(db);
  return db
    .select()
    .from(pods)
    .orderBy(pods.createdAt)
    .all()
    .map((r) => toDto(r, counts.get(r.id) ?? 0, files.get(r.id) ?? 0));
}

export function getPod(db: Db, id: string): Pod {
  return toDto(podRow(db, id), activeCounts(db).get(id) ?? 0, fileCounts(db).get(id) ?? 0);
}

function validateAuth(b: { auth: string; password_env: string; username: string }) {
  if (b.auth !== 'none' && !b.password_env) {
    throw badRequest(
      'Name the .env variable that holds the pod password (for example POD_1_PASSWORD)',
    );
  }
  if (b.auth === 'basic' && !b.username) throw badRequest('Basic sign-in needs a user name');
}

export function createPod(db: Db, input: CreatePodBody): Pod {
  const b = CreatePodSchema.parse(input);
  validateAuth(b);
  const id = newId('pod');
  db.insert(pods)
    .values({
      id,
      name: b.name,
      url: b.url.replace(/\/+$/, ''),
      auth: b.auth,
      username: b.username,
      passwordEnv: b.password_env,
      maxConcurrent: b.max_concurrent,
      hourlyRate: b.hourly_rate,
      createdAt: now(),
    })
    .run();
  return getPod(db, id);
}

export function patchPod(db: Db, id: string, b: PatchPodBody): Pod {
  const r = podRow(db, id);
  const merged = {
    auth: b.auth ?? r.auth,
    password_env: b.password_env ?? r.passwordEnv,
    username: b.username ?? r.username,
  };
  validateAuth(merged);
  const connectionChanged =
    (b.url !== undefined && b.url !== r.url) ||
    b.auth !== undefined ||
    b.password_env !== undefined ||
    b.username !== undefined;
  db.update(pods)
    .set({
      name: b.name ?? r.name,
      url: b.url ? b.url.replace(/\/+$/, '') : r.url,
      auth: merged.auth,
      username: merged.username,
      passwordEnv: merged.password_env,
      maxConcurrent: b.max_concurrent ?? r.maxConcurrent,
      hourlyRate: b.hourly_rate === undefined ? r.hourlyRate : b.hourly_rate,
      ...(connectionChanged
        ? { state: 'unknown', lastError: null, checks: null, downSince: null }
        : {}),
    })
    .where(eq(pods.id, id))
    .run();
  if (connectionChanged) forgetPodFiles(db, id);
  return getPod(db, id);
}

export function deletePod(db: Db, id: string) {
  podRow(db, id);
  const busy = activeCounts(db).get(id) ?? 0;
  if (busy > 0) {
    throw conflict({
      code: 'POD_BUSY',
      message: `The pod has ${busy} job${busy === 1 ? '' : 's'} in progress. Cancel them first.`,
    });
  }
  db.delete(pods).where(eq(pods.id, id)).run();
}

/** A ComfyUI client for the pod, or why one can't be made. */
export function clientFor(r: PodRow): ComfyClient | { error: string; state: PodState } {
  let auth: PodAuth = { kind: 'none' };
  if (r.auth !== 'none') {
    const secret = secretFor(r);
    if (!secret) {
      return { error: `${r.passwordEnv} is not set in .env`, state: 'no_password' };
    }
    auth =
      r.auth === 'basic'
        ? { kind: 'basic', username: r.username, password: secret }
        : { kind: 'bearer', token: secret };
  }
  return new ComfyClient(r.url, auth);
}

/** Records that the pod can't be used, and since when. */
export function markPodDown(db: Db, id: string, state: PodState, error: string) {
  const r = podRow(db, id);
  db.update(pods)
    .set({ state, lastError: error, lastCheckedAt: now(), downSince: r.downSince ?? now() })
    .where(eq(pods.id, id))
    .run();
  if (!r.downSince) {
    recordProblem(db, { kind: 'pod_down', message: `${r.name}: ${error}`, podId: id });
  }
}

/**
 * Records that the pod answers. If it had gone away, its uploads are forgotten (it may have
 * restarted with an empty disk) and its lost jobs are polled again: a render that survived
 * carries on, and one the pod no longer knows is marked lost again.
 */
export function markPodUp(db: Db, id: string, gpu?: string | null) {
  const r = podRow(db, id);
  db.update(pods)
    .set({
      state: 'ready',
      lastError: null,
      lastCheckedAt: now(),
      downSince: null,
      ...(gpu !== undefined ? { gpu } : {}),
    })
    .where(eq(pods.id, id))
    .run();
  if (r.downSince) {
    forgetPodFiles(db, id);
    db.update(jobs)
      .set({ status: 'running', error: null })
      .where(and(eq(jobs.podId, id), eq(jobs.status, 'lost')))
      .run();
  }
}

/** Asks the pod for its system stats and records whether it answers. */
export async function pingPod(db: Db, id: string): Promise<PodState> {
  const r = podRow(db, id);
  const client = clientFor(r);
  if (!(client instanceof ComfyClient)) {
    markPodDown(db, id, client.state, client.error);
    return client.state;
  }
  try {
    const stats = await client.systemStats();
    const gpu =
      stats.devices?.[0]?.name?.replace(/^cuda:\d+\s*/, '').replace(/\s*:.*$/, '') ?? null;
    markPodUp(db, id, gpu);
    return 'ready';
  } catch (e) {
    const status = e instanceof ComfyError ? e.status : undefined;
    const state: PodState = status === 401 || status === 403 ? 'auth_failed' : 'offline';
    markPodDown(db, id, state, (e as Error).message);
    return state;
  }
}

/**
 * Full check: is the pod up, and does it have the nodes and models each workflow needs?
 * Checks the latest version of every workflow, or only the ones given (kept alongside the
 * earlier results for other workflows).
 */
export async function checkPod(db: Db, id: string, workflowIds?: string[]): Promise<Pod> {
  const state = await pingPod(db, id);
  if (state !== 'ready') return getPod(db, id);
  const client = clientFor(podRow(db, id)) as ComfyClient;
  try {
    const info = await client.objectInfo();
    const ids = workflowIds ?? listWorkflowRows(db, { latestOnly: true }).map((w) => w.id);
    const checks = ids.map((wid) => {
      const w = loadWorkflow(db, wid);
      return checkWorkflowOnPod(info, {
        id: w.id,
        name: `${w.name} v${w.version}`,
        graph: w.graph,
        mapping: w.mapping,
      });
    });
    const keep = workflowIds
      ? ((podRow(db, id).checks as WorkflowCheck[] | null) ?? []).filter(
          (c) => !workflowIds.includes(c.workflow_id),
        )
      : [];
    db.update(pods)
      .set({ checks: [...keep, ...checks] })
      .where(eq(pods.id, id))
      .run();
  } catch (e) {
    markPodDown(db, id, 'offline', (e as Error).message);
  }
  return getPod(db, id);
}

/** Did the pod's last check find everything the workflow needs? undefined: not checked. */
export function podFitsWorkflow(p: PodRow, workflowId: string): boolean | undefined {
  const c = ((p.checks as WorkflowCheck[] | null) ?? []).find((x) => x.workflow_id === workflowId);
  if (!c) return undefined;
  return c.missing_nodes.length === 0 && c.missing_models.length === 0;
}

/** Pods that can take another job now, least busy first. */
export function podsWithRoom(db: Db): PodRow[] {
  const counts = activeCounts(db);
  return db
    .select()
    .from(pods)
    .where(and(inArray(pods.state, ['ready', 'unknown'])))
    .all()
    .filter((p) => (counts.get(p.id) ?? 0) < p.maxConcurrent)
    .sort(
      (a, b) =>
        (counts.get(a.id) ?? 0) / a.maxConcurrent - (counts.get(b.id) ?? 0) / b.maxConcurrent,
    );
}

export function podCounts(db: Db): { total: number; working: number } {
  const all = db.select({ state: pods.state }).from(pods).all();
  return { total: all.length, working: all.filter((p) => p.state === 'ready').length };
}
