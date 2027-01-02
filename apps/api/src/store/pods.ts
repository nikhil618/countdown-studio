import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  ON_POD_STATUSES,
  type CreatePodBody,
  type PatchPodBody,
  type Pod,
  type PodMemory,
  type PodState,
  type WorkflowCheck,
  CreatePodBody as CreatePodSchema,
} from '@studio/shared';
import { ComfyClient, ComfyError, type PodAuth } from '../comfy/client.js';
import { checkWorkflowOnPod } from '../comfy/check.js';
import { needsExtras } from '../comfy/joins.js';
import { readSecret } from '../config.js';
import { refreshShotStatus } from './jobs.js';
import { recordProblem } from './system.js';
import type { Db } from '../db/index.js';
import { jobs, podFiles, pods } from '../db/schema.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { listWorkflowRows, loadWorkflow, usedAmong, workflowsInUse } from './workflows.js';

export type PodRow = typeof pods.$inferSelect;
type JobRow = typeof jobs.$inferSelect;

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

function toDto(db: Db, r: PodRow, active: number, files: number): Pod {
  const checks = r.checks as WorkflowCheck[] | null;
  // Worked out when read, not when checked: changing a default changes it at once.
  const used = checks?.length
    ? usedAmong(
        db,
        checks.map((c) => c.workflow_id),
      )
    : undefined;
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
    checks: checks?.map((c) => ({ ...c, in_use: used!.has(c.workflow_id) })) ?? null,
    memory: (r.memory as PodMemory | null) ?? null,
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
    .map((r) => toDto(db, r, counts.get(r.id) ?? 0, files.get(r.id) ?? 0));
}

export function getPod(db: Db, id: string): Pod {
  return toDto(db, podRow(db, id), activeCounts(db).get(id) ?? 0, fileCounts(db).get(id) ?? 0);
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
    recordProblem(db, {
      kind: 'pod_down',
      message: `${r.name}: ${error}`,
      podId: id,
      // A stopped or restarting pod is expected; a wrong password is not.
      known: state === 'offline' ? 'pod_away' : undefined,
    });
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
    const back = db
      .update(jobs)
      .set({ status: 'running', error: null })
      .where(and(eq(jobs.podId, id), eq(jobs.status, 'lost')))
      .returning({ shotId: jobs.shotId })
      .all();
    for (const { shotId } of back) if (shotId) refreshShotStatus(db, shotId);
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

const GB = 1024 ** 3;

/** ComfyUI flags that push models out of VRAM between jobs, and what to tell the person. */
const UNLOADING_FLAGS: [string, string][] = [
  [
    '--disable-smart-memory',
    'ComfyUI is started with --disable-smart-memory, so it unloads every model after each job. Remove that flag from the pod’s ComfyUI start command.',
  ],
  [
    '--lowvram',
    'ComfyUI is started with --lowvram, which keeps parts of each model in system RAM. Remove it; a 32 GB card does not need it.',
  ],
  [
    '--novram',
    'ComfyUI is started with --novram, which keeps models out of VRAM. Remove it from the start command.',
  ],
  ['--cpu', 'ComfyUI is started with --cpu, so it does not use the GPU at all. Remove it.'],
  [
    '--cache-none',
    'ComfyUI is started with --cache-none, so it reloads the models for every job. Remove it.',
  ],
];

/** What a pod's /system_stats says about keeping models loaded. */
export function podMemory(stats: {
  system?: Record<string, unknown>;
  devices?: { vram_total?: number }[];
}): PodMemory {
  const argv = Array.isArray(stats.system?.argv) ? (stats.system.argv as unknown[]) : [];
  const flags = argv.filter((a): a is string => typeof a === 'string' && a.startsWith('--'));
  const vram = stats.devices?.[0]?.vram_total;
  const ram = stats.system?.ram_total;
  const ramGb = typeof ram === 'number' ? Math.round(ram / GB) : null;
  const warnings = UNLOADING_FLAGS.filter(([f]) => flags.includes(f)).map(([, w]) => w);
  if (ramGb !== null && ramGb < 48) {
    warnings.push(
      `This pod has ${ramGb} GB of system RAM. Models that leave VRAM wait in RAM; with 64 GB or more, switching between model sets doesn’t reload them from disk.`,
    );
  }
  return {
    vram_total_gb: typeof vram === 'number' ? Math.round(vram / GB) : null,
    ram_total_gb: ramGb,
    flags,
    warnings,
  };
}

/**
 * Full check: is the pod up, and does it have the nodes and models each workflow needs?
 * Checks the latest version of every workflow and any other version in use, or only the ones
 * given (kept alongside the earlier results for other workflows).
 */
export async function checkPod(db: Db, id: string, workflowIds?: string[]): Promise<Pod> {
  const state = await pingPod(db, id);
  if (state !== 'ready') return getPod(db, id);
  const client = clientFor(podRow(db, id)) as ComfyClient;
  try {
    const [info, stats] = await Promise.all([client.objectInfo(), client.systemStats()]);
    db.update(pods)
      .set({ memory: podMemory(stats) })
      .where(eq(pods.id, id))
      .run();
    const ids = workflowIds ?? [
      ...new Set([
        ...listWorkflowRows(db, { latestOnly: true }).map((w) => w.id),
        ...workflowsInUse(db),
      ]),
    ];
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

const checkOf = (p: PodRow, workflowId: string) =>
  ((p.checks as WorkflowCheck[] | null) ?? []).find((x) => x.workflow_id === workflowId);

/** Did the pod's last check find everything the workflow needs? undefined: not checked. */
export function podFitsWorkflow(p: PodRow, workflowId: string): boolean | undefined {
  const c = checkOf(p, workflowId);
  // Checks made before the studio looked for its newest nodes don't say whether the pod has them.
  if (!c || c.flashvsr === undefined) return undefined;
  return c.missing_nodes.length === 0 && c.missing_models.length === 0;
}

/** Did the pod's last check find the nodes that save take data and join shots? */
export const hasStudioNodes = (p: PodRow, workflowId: string) =>
  !!checkOf(p, workflowId)?.studio_nodes;

/** What the pod's last check found that makes H3 shots faster or cleaner. */
export function podSpeed(p: PodRow, workflowId: string) {
  const c = checkOf(p, workflowId);
  return {
    sparse: !!c?.sparse_attention,
    mtVae: c?.mt_vae ?? null,
    lora: c?.speed_lora ?? null,
    upscaler: c?.upscaler ?? null,
  };
}

/** Does the pod have the studio's nodes that this job needs, if it needs any? */
export function hasNodesFor(p: PodRow, j: Pick<JobRow, 'workflowId' | 'inputs'>) {
  const { joins, part, draft, upscale } = j.inputs;
  const c = checkOf(p, j.workflowId);
  if (upscale?.flash) return !!c?.flashvsr;
  if (draft && !c?.speed_lora) return false;
  if (upscale) return c?.upscale_lacks === null;
  if (part) return !!c?.studio_redo && (!part.clip || !!c.studio_extras);
  if (!joins) return true;
  return !!c?.studio_nodes && (!needsExtras(joins) || !!c.studio_extras);
}

/** Can the pod run this job? undefined: its workflow isn't checked there yet. */
export function podFitsJob(p: PodRow, j: Pick<JobRow, 'workflowId' | 'inputs'>) {
  const fits = podFitsWorkflow(p, j.workflowId);
  // FlashVSR has its own nodes, and uses nothing of the workflow the take was made with.
  if (j.inputs.upscale?.flash) return fits === undefined ? undefined : hasNodesFor(p, j);
  return fits && hasNodesFor(p, j);
}

const NO_STUDIO_NODES =
  'No pod has the Countdown Studio nodes, which join shots and make part of a take again. Copy the pod/countdown_continuity folder into ComfyUI/custom_nodes on the pod and restart ComfyUI.';
const OLD_STUDIO_NODES =
  'The Countdown Studio nodes on your pods are too old for this render. Copy the pod/countdown_continuity folder into ComfyUI/custom_nodes again, over the old one, and restart ComfyUI.';

const NO_SPEED_LORA =
  'No pod has the speed LoRA that drafts need. Run pod/get-draft-files.sh on the pod, then press Check, or render without Draft.';
const UPSCALE_LACKS = {
  comfyui:
    'Upscaling needs ComfyUI 0.44 or later on the pod. Update ComfyUI, restart it, then press Check.',
  studio_nodes: OLD_STUDIO_NODES,
  model:
    'No pod’s ComfyUI lists the H3 upscale model. Run the newest pod/get-draft-files.sh on the pod, even if the file is there, as it also links it where ComfyUI looks. Restart ComfyUI, then press Check.',
};

const NO_FLASHVSR =
  'No pod has FlashVSR. Run pod/get-flashvsr.sh on the pod, restart ComfyUI, then press Check.';

/** Why pods that fit the job's workflow still can't take it. */
export function nodesMissing(all: PodRow[], j: Pick<JobRow, 'workflowId' | 'inputs'>) {
  const checks = all.flatMap((p) => checkOf(p, j.workflowId) ?? []);
  if (j.inputs.upscale?.flash) return NO_FLASHVSR;
  if (j.inputs.draft && !checks.some((c) => c.speed_lora)) return NO_SPEED_LORA;
  if (!checks.some((c) => c.studio_nodes)) return NO_STUDIO_NODES;
  if (j.inputs.upscale) {
    const lacks = checks.flatMap((c) => c.upscale_lacks ?? []);
    // The pod that is closest to having everything.
    const closest = (['model', 'studio_nodes', 'comfyui'] as const).find((l) => lacks.includes(l));
    if (closest) return UPSCALE_LACKS[closest];
  }
  return OLD_STUDIO_NODES;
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
