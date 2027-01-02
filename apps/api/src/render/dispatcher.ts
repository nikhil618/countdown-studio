import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { ON_POD_STATUSES } from '@studio/shared';
import {
  ComfyClient,
  ComfyError,
  historyError,
  outputFiles,
  savedTake,
  type HistoryEntry,
} from '../comfy/client.js';
import { namedTakes } from '../comfy/joins.js';
import { shotGraph } from '../comfy/shotgraph.js';
import { usesMtVae } from '../comfy/speed.js';
import { FLASH_OUTPUT, flashGraph } from '../comfy/flashvsr.js';
import { namedUpscale } from '../comfy/upscale.js';
import { createHash } from 'node:crypto';
import { needsBlank, outputsFor, runInputsFor } from '../comfy/mapping.js';
import type { Db } from '../db/index.js';
import { jobs, pods } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { conflict, now } from '../lib/http.js';
import { ensureBlob } from '../store/library.js';
import {
  cancelableJob,
  ext,
  finishJob,
  jobRow,
  refreshShotStatus,
  type JobRow,
} from '../store/jobs.js';
import {
  cachedPodFile,
  checkPod,
  clientFor,
  forgetPodFiles,
  hasNodesFor,
  hasStudioNodes,
  markPodDown,
  nodesMissing,
  pingPod,
  podFitsJob,
  podFitsWorkflow,
  podRow,
  podSpeed,
  podsWithRoom,
  rememberPodFile,
  type PodRow,
} from '../store/pods.js';
import { loadWorkflow } from '../store/workflows.js';
import { stoppedBatchIds } from '../store/batches.js';
import { HoldKeeper } from '../store/holds.js';
import { inGroups, podLoads, podsForGroup } from '../store/queue.js';
import { getSystemSettings, recordProblem } from '../store/system.js';

type Log = {
  info: (o: object | string, m?: string) => void;
  warn: (o: object | string, m?: string) => void;
};

export type DispatcherOptions = {
  /** How often to hand out queued jobs and poll running ones. */
  tickMs?: number;
  /** How often to ping every pod. */
  healthMs?: number;
  /** How often to ping a pod that stopped answering, to see if it is back. */
  downPingMs?: number;
  /** How often to look again for the studio's nodes on a pod without them. */
  nodeCheckMs?: number;
  /** How often to look whether shots on hold can go. */
  holdsMs?: number;
  /** How long shots on hold together wait for more of them. */
  holdSettleMs?: number;
  /** How long a pod may stay silent before its jobs move on or are marked lost. */
  lostAfterMs?: number;
  /** Times a job is put back in the queue after pods go away, before it fails. */
  maxAttempts?: number;
  /** Longest a render may run; defaults to the render time limit in Settings (tests). */
  renderTimeoutMs?: number;
  /** Called with the files a finished job brought back. */
  onOutputs?: (shas: string[]) => void;
};

const CLIENT_ID = 'countdown-studio';

/** A 1×1 PNG, sent to picture slots set to `blank` when a job has no picture for them. */
const BLANK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
export const BLANK_SHA = createHash('sha256').update(BLANK_PNG).digest('hex');

/**
 * Runs jobs on a pool of pods, in-process. Each tick:
 * - pings pods that stopped answering, and deals with ones silent for too long: jobs that never
 *   began rendering go back in the queue, jobs that did are marked lost and wait for you;
 * - checks each free pod has the nodes and models a waiting job's workflow needs;
 * - hands waiting jobs to the least busy pod that fits (uploading each picture once per pod);
 * - polls running jobs, and saves finished outputs to the blob store.
 * All state lives in the database, so a restart picks up where it left off.
 */
export class Dispatcher {
  private timer?: NodeJS.Timeout;
  private healthTimer?: NodeJS.Timeout;
  private inflight = new Map<string, Promise<void>>();
  private checking = new Map<string, Promise<unknown>>();
  /** Uploads under way, by pod and file, so two jobs never send the same file at once. */
  private uploads = new Map<string, Promise<string>>();
  private lastDownPing = new Map<string, number>();
  private lastNodeCheck = new Map<string, number>();
  private holds: HoldKeeper;
  private lastHolds = 0;
  private ticking?: Promise<void>;
  private stopped = false;
  /** Models of the job last handed out, so its group finishes before another starts. */
  private lastGroup?: string;

  constructor(
    private db: Db,
    private blobs: BlobStore,
    private log: Log,
    private opts: DispatcherOptions = {},
  ) {
    this.holds = new HoldKeeper(db, undefined, opts.holdSettleMs);
  }

  private get lostAfterMs() {
    return this.opts.lostAfterMs ?? 60_000;
  }
  private get maxAttempts() {
    return this.opts.maxAttempts ?? 3;
  }

  start() {
    this.recover();
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 1500);
    this.healthTimer = setInterval(() => void this.pingAll(), this.opts.healthMs ?? 30_000);
    void this.pingAll();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.healthTimer);
    await this.idle();
  }

  /**
   * After a restart: uploads that never reached the pod go back to the queue; jobs the pod
   * accepted are polled again, and the pod's answer decides what happens next. Lost ones stay
   * lost, already reported: markPodUp polls them again once their pod answers.
   */
  recover() {
    const rows = this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, ['uploading', 'running', 'downloading']))
      .all();
    for (const r of rows) {
      if (r.comfyPromptId && r.podId) {
        this.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, r.id)).run();
      } else {
        this.requeue(r.id);
      }
    }
    // Before 2026-12-30 a shot kept saying it was rendering after its render was lost.
    const lost = this.db
      .selectDistinct({ shotId: jobs.shotId })
      .from(jobs)
      .where(eq(jobs.status, 'lost'))
      .all();
    for (const { shotId } of lost) if (shotId) refreshShotStatus(this.db, shotId);
  }

  async pingAll() {
    const ids = this.db.select({ id: pods.id }).from(pods).all();
    await Promise.allSettled(ids.map((p) => pingPod(this.db, p.id)));
  }

  /** One round of work. Safe to call at any time; overlapping calls are skipped. */
  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = this.round().finally(() => (this.ticking = undefined));
    return this.ticking;
  }

  private async round() {
    try {
      await this.pingDownPods();
      this.handleGonePods();
      this.moveHolds();
      await this.assignQueued();
      const running = this.db
        .select()
        .from(jobs)
        .where(eq(jobs.status, 'running'))
        .all()
        .filter((j) => j.comfyPromptId && j.podId && !this.inflight.has(j.id));
      for (const j of running) this.track(j.id, () => this.poll(j));
    } catch (e) {
      this.log.warn({ err: e }, 'dispatcher tick failed');
    }
  }

  /** Shots on hold whose pictures arrived and that pass the checks join the queue. */
  private moveHolds() {
    if (Date.now() - this.lastHolds < (this.opts.holdsMs ?? 5000)) return;
    this.lastHolds = Date.now();
    try {
      this.holds.round();
    } catch (e) {
      this.log.warn({ err: e }, 'looking after shots on hold failed');
    }
  }

  /** Resolves once no tick or job work is in flight (tests). */
  async idle() {
    for (;;) {
      const busy = [this.ticking, ...this.inflight.values(), ...this.checking.values()].filter(
        Boolean,
      );
      if (busy.length === 0) return;
      await Promise.allSettled(busy);
    }
  }

  private track(id: string, fn: () => Promise<void>) {
    const p = fn()
      .catch((e) => this.log.warn({ err: e, job: id }, 'job step failed'))
      .finally(() => {
        if (this.inflight.get(id) === p) this.inflight.delete(id);
      });
    this.inflight.set(id, p);
  }

  // ---------- Pod health ----------

  private async pingDownPods() {
    const every = this.opts.downPingMs ?? 10_000;
    const t = Date.now();
    const down = this.db.select().from(pods).where(isNotNull(pods.downSince)).all();
    const due = down.filter((p) => t - (this.lastDownPing.get(p.id) ?? 0) >= every);
    for (const p of due) this.lastDownPing.set(p.id, t);
    await Promise.allSettled(due.map((p) => pingPod(this.db, p.id)));
  }

  /** Pods silent for too long: move their waiting work on, and mark started renders lost. */
  private handleGonePods() {
    const t = Date.now();
    const gone = this.db
      .select()
      .from(pods)
      .where(isNotNull(pods.downSince))
      .all()
      .filter((p) => t - Date.parse(p.downSince!) >= this.lostAfterMs);
    for (const p of gone) {
      const onPod = this.db
        .select()
        .from(jobs)
        .where(and(eq(jobs.podId, p.id), inArray(jobs.status, ON_POD_STATUSES)))
        .all();
      for (const j of onPod) {
        if (!j.renderStartedAt && j.status !== 'downloading') {
          this.retry(j.id, `${p.name} stopped answering before it began this render.`);
        } else {
          this.markLost(
            j.id,
            `${p.name} stopped answering while rendering. The render had already started, so it won’t restart by itself.`,
          );
        }
      }
    }
  }

  private markLost(id: string, error: string) {
    const before = jobRow(this.db, id).status;
    this.db.update(jobs).set({ status: 'lost', error }).where(eq(jobs.id, id)).run();
    const r = jobRow(this.db, id);
    if (r.shotId) refreshShotStatus(this.db, r.shotId);
    if (before !== 'lost') {
      recordProblem(this.db, {
        kind: 'job_lost',
        known: 'pod_away',
        message: error,
        jobId: id,
        podId: r.podId,
        projectId: r.projectId,
        shotId: r.shotId,
      });
    }
    this.log.warn({ job: id }, 'job lost with its pod');
  }

  /**
   * Has every pod with room been checked for the workflows that are waiting? One that lacked the
   * studio's nodes is looked at again now and then, as they are added while the studio runs.
   */
  private async ensureChecks(waiting: JobRow[]) {
    const workflowIds = [...new Set(waiting.map((j) => j.workflowId))];
    const shots = waiting.filter((j) => j.kind === 'shot_video' || j.kind === 'upscale');
    const work: Promise<unknown>[] = [];
    for (const p of podsWithRoom(this.db)) {
      const again =
        Date.now() - (this.lastNodeCheck.get(p.id) ?? 0) >= (this.opts.nodeCheckMs ?? 60_000);
      const lacks = (j: JobRow) =>
        (!j.inputs.upscale?.flash && !hasStudioNodes(p, j.workflowId)) || !hasNodesFor(p, j);
      const need = workflowIds.filter(
        (w) =>
          podFitsWorkflow(p, w) === undefined ||
          (again && shots.some((j) => j.workflowId === w && lacks(j))),
      );
      if (need.length === 0) continue;
      let c = this.checking.get(p.id);
      if (!c) {
        this.lastNodeCheck.set(p.id, Date.now());
        c = checkPod(this.db, p.id, need)
          .catch((e) => this.log.warn({ err: e, pod: p.id }, 'pod check failed'))
          .finally(() => this.checking.delete(p.id));
        this.checking.set(p.id, c);
      }
      work.push(c);
    }
    await Promise.allSettled(work);
  }

  // ---------- Handing out work ----------

  private async assignQueued() {
    const waiting = this.db
      .select()
      .from(jobs)
      .where(eq(jobs.status, 'queued'))
      .orderBy(asc(jobs.createdAt))
      .all();
    const held = stoppedBatchIds(this.db);
    // Jobs that need the same models go together, so a pod works through one set at a time.
    const { jobs: queued, key } = inGroups(
      this.db,
      // One made from a take or a panel that is still coming goes out once it is here.
      waiting.filter(
        (j) =>
          (!j.batchId || !held.has(j.batchId)) &&
          !j.inputs.wait &&
          !j.inputs.panel?.after &&
          !j.inputs.upscale?.wait,
      ),
      this.lastGroup,
    );
    if (queued.length === 0) return;
    await this.ensureChecks(queued);
    // Could a waiting job of this model group go to this pod? (As of the start of this pass;
    // jobs handed out meanwhile are seen on the next tick.)
    const seen = new Map<string, boolean>();
    const wanted = (p: PodRow, group: string) => {
      const k = `${p.id}\n${group}`;
      let v = seen.get(k);
      if (v === undefined) {
        v = queued.some(
          (q) =>
            key(q) === group &&
            (!q.pinnedPodId || q.pinnedPodId === p.id) &&
            q.avoidPodId !== p.id &&
            podFitsJob(p, q) === true,
        );
        seen.set(k, v);
      }
      return v;
    };
    for (const j of queued) {
      if (jobRow(this.db, j.id).status !== 'queued') continue;
      const pod = this.pickPod(j, key(j), wanted);
      if (!pod) continue;
      // Remember when the pod has to load other models for this job: those runs are the slow ones.
      const group = key(j);
      const load = podLoads(this.db, [pod.id]).get(pod.id);
      const switched = !(load?.busy.has(group) || (load?.busy.size === 0 && load.last === group));
      this.db
        .update(jobs)
        .set({
          status: 'uploading',
          podId: pod.id,
          startedAt: now(),
          error: null,
          modelsSwitched: switched,
        })
        .where(and(eq(jobs.id, j.id), eq(jobs.status, 'queued')))
        .run();
      if (j.shotId) refreshShotStatus(this.db, j.shotId);
      this.lastGroup = group;
      this.track(j.id, () => this.launch(jobRow(this.db, j.id)));
    }
  }

  /**
   * A pod with room that may take the job and has what its workflow needs. Pods keep the models
   * they have loaded: one already on the job's models comes first, a pod busy with other models
   * waits until they finish, and least busy breaks ties.
   */
  private pickPod(
    j: JobRow,
    group: string,
    wanted: (p: PodRow, group: string) => boolean,
  ): PodRow | undefined {
    const allowed = (p: PodRow) =>
      (!j.pinnedPodId || p.id === j.pinnedPodId) && p.id !== j.avoidPodId;
    const fit = podsWithRoom(this.db).filter((p) => allowed(p) && podFitsJob(p, j) === true);
    const loads = podLoads(
      this.db,
      fit.map((p) => p.id),
    );
    const pod = podsForGroup(fit, loads, group, wanted)[0];
    if (pod) return pod;
    if (fit.length) return undefined; // a pod could take it once it finishes its current models
    // Say why it waits when no pod could ever take it as things stand.
    const ready = this.db.select().from(pods).where(eq(pods.state, 'ready')).all().filter(allowed);
    if (ready.length && ready.every((p) => podFitsJob(p, j) === false)) {
      if (j.inputs.upscale?.flash || ready.some((p) => podFitsWorkflow(p, j.workflowId))) {
        const error = nodesMissing(ready, j);
        if (j.error !== error) this.db.update(jobs).set({ error }).where(eq(jobs.id, j.id)).run();
        return undefined;
      }
      const w = loadWorkflow(this.db, j.workflowId);
      const check = (
        (ready[0]!.checks as {
          workflow_id: string;
          missing_nodes: string[];
          missing_models: string[];
        }[]) ?? []
      ).find((c) => c.workflow_id === j.workflowId);
      const missing = [...(check?.missing_nodes ?? []), ...(check?.missing_models ?? [])];
      const error = `No pod has everything ${w.name} v${w.version} needs${missing.length ? ` (missing ${missing.join(', ')})` : ''}. Add it to a pod, then check the pod again.`;
      if (j.error !== error) {
        this.db.update(jobs).set({ error }).where(eq(jobs.id, j.id)).run();
      }
    }
    return undefined;
  }

  /** Back to the queue without counting it as an attempt (a restart, a move). */
  private requeue(id: string, patch: Partial<JobRow> = {}) {
    this.db
      .update(jobs)
      .set({
        status: 'queued',
        podId: null,
        startedAt: null,
        comfyPromptId: null,
        renderStartedAt: null,
        ...patch,
      })
      .where(eq(jobs.id, id))
      .run();
    const r = jobRow(this.db, id);
    if (r.shotId) refreshShotStatus(this.db, r.shotId);
  }

  /** Back to the queue after a pod problem, until it has been tried too often. */
  private retry(id: string, reason: string) {
    const r = jobRow(this.db, id);
    const attempts = r.attempts + 1;
    if (attempts >= this.maxAttempts) {
      finishJob(this.db, id, 'failed', {
        error: `${reason} Gave up after ${attempts} tries on pods that went away.`,
      });
      return;
    }
    this.requeue(id, { attempts, error: `${reason} Waiting for another pod.` });
  }

  /** Is this a problem with the pod (try another later) rather than with the job? */
  private podProblem(podId: string, e: unknown): boolean {
    if (!(e instanceof ComfyError)) return false;
    if (e.status === 401 || e.status === 403) {
      markPodDown(this.db, podId, 'auth_failed', e.message);
      return true;
    }
    if (e.status === undefined || e.status >= 500) {
      markPodDown(this.db, podId, 'offline', e.message);
      return true;
    }
    return false;
  }

  private client(podId: string): ComfyClient | undefined {
    const c = clientFor(podRow(this.db, podId));
    if (c instanceof ComfyClient) return c;
    markPodDown(this.db, podId, c.state, c.error);
    return undefined;
  }

  /** Is the job still at this step on this pod (not moved, canceled or handed out again)? */
  private still(id: string, status: string, podId: string, promptId?: string | null) {
    const r = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
    return (
      !!r &&
      r.status === status &&
      r.podId === podId &&
      (promptId === undefined || r.comfyPromptId === promptId)
    );
  }

  private async launch(j: JobRow) {
    const podId = j.podId!;
    const client = this.client(podId);
    if (!client) return this.requeue(j.id);
    const w = loadWorkflow(this.db, j.workflowId);
    const flash = j.inputs.upscale?.flash;
    let usedCache = false;
    try {
      const upload = async (
        f: { sha256: string; filename: string; mime: string },
        bytes?: Buffer,
      ) => {
        const cached = cachedPodFile(this.db, podId, f.sha256);
        if (cached) {
          usedCache = true;
          return cached;
        }
        const key = `${podId}:${f.sha256}`;
        let up = this.uploads.get(key);
        if (!up) {
          up = (async () => {
            const data = bytes ?? (await streamToBuffer(this.blobs.read(f.sha256)));
            const name = await client.uploadImage(
              `${f.sha256.slice(0, 16)}${ext(f)}`,
              data,
              f.mime,
            );
            rememberPodFile(this.db, podId, f.sha256, name);
            return name;
          })().finally(() => this.uploads.delete(key));
          this.uploads.set(key, up);
        }
        return up;
      };
      const pictures: string[] = [];
      for (const f of j.inputs.pictures) pictures.push(await upload(f));
      const audios: string[] = [];
      for (const f of j.inputs.audios) audios.push(await upload(f));
      const blank =
        !flash && needsBlank(w.mapping, pictures.length)
          ? await upload(
              { sha256: BLANK_SHA, filename: 'studio_blank_1x1.png', mime: 'image/png' },
              BLANK_PNG,
            )
          : undefined;
      const held = await namedTakes(j.inputs, (f) => upload(f));
      const guide = j.inputs.guide && (await upload(j.inputs.guide));
      const upscale = flash
        ? undefined
        : await namedUpscale(j, podSpeed(podRow(this.db, podId), w.id).upscaler, (f) => upload(f));
      const video = flash && (await upload(j.inputs.upscale!.file));
      if (!this.still(j.id, 'uploading', podId)) return;
      const pod = podRow(this.db, podId);
      const speed = podSpeed(pod, w.id);
      const shot = j.kind === 'shot_video' || j.kind === 'upscale';
      const graph = video
        ? flashGraph({ ...flash!, video, seed: j.seed })
        : shotGraph(w, runInputsFor(j, w.purpose, { pictures, audios, blank }), {
            guide,
            save: shot && hasStudioNodes(pod, w.id),
            ...(shot && {
              held,
              upscale,
              lora: j.inputs.draft ? (speed.lora ?? undefined) : undefined,
              sparse: j.inputs.fast && speed.sparse,
              vae: this.fitsMtVae(j) ? speed.mtVae : null,
            }),
          });
      const promptId = await client.queuePrompt(graph, CLIENT_ID);
      if (!this.still(j.id, 'uploading', podId)) {
        await client.cancel(promptId).catch(() => {});
        return;
      }
      this.db
        .update(jobs)
        .set({ status: 'running', comfyPromptId: promptId, sentGraph: graph })
        .where(eq(jobs.id, j.id))
        .run();
      if (j.shotId) refreshShotStatus(this.db, j.shotId);
    } catch (e) {
      if (!this.still(j.id, 'uploading', podId)) return;
      if (this.podProblem(podId, e)) {
        return this.retry(j.id, `${podRow(this.db, podId).name} could not take the job.`);
      }
      // The pod refused the workflow. If it used files uploaded earlier, the pod may have lost
      // them (a restart with a fresh disk): forget them and try once more.
      if (usedCache && e instanceof ComfyError && e.status === 400 && j.attempts === 0) {
        forgetPodFiles(this.db, podId);
        return this.requeue(j.id, { attempts: 1 });
      }
      finishJob(this.db, j.id, 'failed', { error: (e as Error).message });
    }
  }

  /**
   * May the retrained VAE draw this clip? It is a touch brighter than the standard one, so a clip
   * that plays on from another take, or keeps most of one, uses the same VAE as that take.
   */
  private fitsMtVae({ inputs: { part, joins, upscale } }: JobRow) {
    const one = part ?? upscale;
    const kin = (one ? [one] : [joins?.after, joins?.before]).filter((t) => !!t);
    return kin.every((t) => {
      const take = this.db.select().from(jobs).where(eq(jobs.id, t.job_id)).get();
      return !take?.sentGraph || usesMtVae(take.sentGraph);
    });
  }

  private async poll(j: JobRow) {
    const podId = j.podId!;
    const promptId = j.comfyPromptId!;
    const client = this.client(podId);
    if (!client) return;
    const still = (status: string) => this.still(j.id, status, podId, promptId);
    let h;
    try {
      h = await client.history(promptId);
      if (!h) {
        const q = await client.queue();
        if (q.running.includes(promptId)) {
          this.db
            .update(jobs)
            .set({ renderStartedAt: now() })
            .where(and(eq(jobs.id, j.id), isNull(jobs.renderStartedAt)))
            .run();
          if (j.renderStartedAt) await this.checkTimeout(j, client);
          return;
        }
        if (q.pending.includes(promptId)) return;
        h = await client.history(promptId);
        if (!h) {
          if (!still('running')) return;
          const name = podRow(this.db, podId).name;
          if (!jobRow(this.db, j.id).renderStartedAt) {
            return this.retry(j.id, `${name} restarted before it began this render.`);
          }
          return this.markLost(
            j.id,
            `${name} restarted and no longer has this render. It had already started, so it won’t restart by itself.`,
          );
        }
      }
    } catch (e) {
      // Keep the job: the pod may come back, and the next tick polls again.
      this.podProblem(podId, e);
      return;
    }
    if (!still('running')) return;
    const err = historyError(h);
    if (err) return finishJob(this.db, j.id, 'failed', { error: err });
    if (!h.status?.completed && h.status?.status_str !== 'success') return;

    const w = loadWorkflow(this.db, j.workflowId);
    const files = j.inputs.upscale?.flash
      ? outputFiles(h, FLASH_OUTPUT)
      : outputFiles(h, w.mapping.output_node_id, outputsFor(w.mapping, j.inputs.only));
    if (files.length === 0) {
      return finishJob(this.db, j.id, 'failed', {
        error: 'The workflow finished but saved no files. Check its output node.',
      });
    }
    this.db
      .update(jobs)
      .set({ status: 'downloading', renderStartedAt: j.renderStartedAt ?? now() })
      .where(eq(jobs.id, j.id))
      .run();
    try {
      const outputs = [];
      for (const f of files) {
        const { stream, mime } = await client.view(f);
        const { sha256, bytes } = await this.blobs.put(stream);
        ensureBlob(this.db, { sha256, bytes, mime, filename: f.filename });
        outputs.push({ sha256, bytes, mime, filename: f.filename, name: f.name });
      }
      const takeData = await this.takeData(client, h);
      if (!still('downloading')) return;
      finishJob(this.db, j.id, 'succeeded', { outputs, takeData });
      this.opts.onOutputs?.(outputs.map((o) => o.sha256));
      this.log.info({ job: j.id, pod: podId, files: outputs.length }, 'job finished');
    } catch (e) {
      if (still('downloading')) {
        this.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, j.id)).run();
      }
      this.podProblem(podId, e);
    }
  }

  /** Keeps the take's latent. A clip is still good without it, so a pod that lost it only warns. */
  private async takeData(client: ComfyClient, h: HistoryEntry) {
    const f = savedTake(h);
    if (!f) return null;
    try {
      const { stream } = await client.view(f);
      const { sha256, bytes } = await this.blobs.put(stream);
      const file = { sha256, mime: 'application/octet-stream', filename: f.filename };
      ensureBlob(this.db, { ...file, bytes });
      return file;
    } catch (e) {
      if (!(e instanceof ComfyError) || !e.status || e.status >= 500) throw e;
      this.log.warn({ err: e }, 'take data missing on the pod');
      return null;
    }
  }

  /** Stops a render that has run longer than the limit, and fails the job. */
  private async checkTimeout(j: JobRow, client: ComfyClient) {
    const limitMs =
      this.opts.renderTimeoutMs ?? getSystemSettings(this.db).render_timeout_min * 60_000;
    if (Date.now() - Date.parse(j.renderStartedAt!) <= limitMs) return;
    if (!this.still(j.id, 'running', j.podId!, j.comfyPromptId)) return;
    const name = podRow(this.db, j.podId!).name;
    const limit =
      limitMs >= 60_000
        ? `${Math.round(limitMs / 60_000)} minutes`
        : `${Math.round(limitMs / 1000)} seconds`;
    finishJob(
      this.db,
      j.id,
      'failed',
      {
        error: `Rendered for more than ${limit} on ${name}, so it was stopped. Raise the render time limit in Settings, or try again.`,
      },
      'job_timeout',
    );
    this.log.warn({ job: j.id, pod: j.podId }, 'render timed out');
    await client.cancel(j.comfyPromptId!).catch(() => {});
  }

  // ---------- Your controls ----------

  /** Stops a job wherever it is. Best effort on the pod; the job is canceled either way. */
  async cancel(id: string) {
    const r = jobRow(this.db, id);
    finishJob(this.db, id, 'canceled');
    await this.stopOnPod(r);
  }

  /**
   * Renders the job somewhere else: on the pod named, or on any pod but its current one.
   * Works on waiting, running and lost jobs; a render already on a pod is stopped there.
   */
  async move(id: string, podId: string | null) {
    const r = cancelableJob(this.db, id);
    if (r.status === 'held')
      throw conflict({
        code: 'JOB_HELD',
        message: r.inputs.hold
          ? 'It is on hold. Release it first.'
          : 'It is on hold until you approve a look in its build.',
      });
    if (podId) {
      podRow(this.db, podId);
      if (podId === r.podId && r.status !== 'lost') {
        throw conflict({ code: 'SAME_POD', message: 'The job is already on that pod.' });
      }
    }
    this.requeue(id, {
      error: null,
      pinnedPodId: podId,
      avoidPodId: podId ? null : r.podId,
    });
    await this.stopOnPod(r);
  }

  private async stopOnPod(r: JobRow) {
    if (!r.comfyPromptId || !r.podId) return;
    const pod = this.db.select().from(pods).where(eq(pods.id, r.podId)).get();
    if (!pod || pod.downSince) return;
    const client = this.client(r.podId);
    await client?.cancel(r.comfyPromptId).catch(() => {});
  }
}

async function streamToBuffer(s: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}
