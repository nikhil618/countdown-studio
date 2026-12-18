import { asc, eq, inArray } from 'drizzle-orm';
import { ComfyClient, ComfyError, historyError, outputFiles } from '../comfy/client.js';
import { applyMapping } from '../comfy/mapping.js';
import type { Db } from '../db/index.js';
import { jobs, pods } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { now } from '../lib/http.js';
import { ensureBlob } from '../store/library.js';
import { ext, finishJob, jobRow, refreshShotStatus, type JobRow } from '../store/jobs.js';
import { clientFor, pingPod, podRow, podsWithRoom } from '../store/pods.js';
import { loadWorkflow } from '../store/workflows.js';

type Log = {
  info: (o: object | string, m?: string) => void;
  warn: (o: object | string, m?: string) => void;
};

export type DispatcherOptions = {
  /** How often to hand out queued jobs and poll running ones. */
  tickMs?: number;
  /** How often to ping every pod. */
  healthMs?: number;
};

const CLIENT_ID = 'countdown-studio';

/**
 * Runs jobs on pods, in-process. Each tick hands queued jobs to pods with room, and polls
 * running jobs until ComfyUI reports them done, then downloads the outputs to the blob store.
 * All state lives in the jobs table, so a restart picks up where it left off.
 */
export class Dispatcher {
  private timer?: NodeJS.Timeout;
  private healthTimer?: NodeJS.Timeout;
  private inflight = new Map<string, Promise<void>>();
  private ticking = false;
  private stopped = false;

  constructor(
    private db: Db,
    private blobs: BlobStore,
    private log: Log,
    private opts: DispatcherOptions = {},
  ) {}

  start() {
    this.recover();
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 1500);
    this.healthTimer = setInterval(() => void this.pingAll(), this.opts.healthMs ?? 60_000);
    void this.pingAll();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.healthTimer);
    await Promise.allSettled(this.inflight.values());
  }

  /** After a restart: half-started uploads go back to the queue; queued prompts resume polling. */
  recover() {
    const rows = this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, ['uploading', 'running', 'downloading']))
      .all();
    for (const r of rows) {
      if (r.comfyPromptId) {
        this.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, r.id)).run();
      } else {
        this.requeue(r.id);
      }
    }
  }

  async pingAll() {
    const ids = this.db.select({ id: pods.id }).from(pods).all();
    await Promise.allSettled(ids.map((p) => pingPod(this.db, p.id)));
  }

  /** One round of work. Safe to call at any time; overlapping calls are skipped. */
  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      this.assignQueued();
      const running = this.db
        .select()
        .from(jobs)
        .where(eq(jobs.status, 'running'))
        .all()
        .filter((j) => j.comfyPromptId && !this.inflight.has(j.id));
      for (const j of running) this.track(j.id, () => this.poll(j));
    } catch (e) {
      this.log.warn({ err: e }, 'dispatcher tick failed');
    } finally {
      this.ticking = false;
    }
  }

  /** Resolves once no job work is in flight (tests). */
  async idle() {
    await Promise.allSettled(this.inflight.values());
  }

  private track(id: string, fn: () => Promise<void>) {
    const p = fn()
      .catch((e) => this.log.warn({ err: e, job: id }, 'job step failed'))
      .finally(() => this.inflight.delete(id));
    this.inflight.set(id, p);
  }

  private assignQueued() {
    const queued = this.db
      .select()
      .from(jobs)
      .where(eq(jobs.status, 'queued'))
      .orderBy(asc(jobs.createdAt))
      .all();
    for (const j of queued) {
      const pod = podsWithRoom(this.db)[0];
      if (!pod) return;
      this.db
        .update(jobs)
        .set({ status: 'uploading', podId: pod.id, startedAt: now(), error: null })
        .where(eq(jobs.id, j.id))
        .run();
      if (j.shotId) refreshShotStatus(this.db, j.shotId);
      this.track(j.id, () => this.launch(jobRow(this.db, j.id)));
    }
  }

  private requeue(id: string) {
    this.db
      .update(jobs)
      .set({ status: 'queued', podId: null, startedAt: null, comfyPromptId: null })
      .where(eq(jobs.id, id))
      .run();
    const r = jobRow(this.db, id);
    if (r.shotId) refreshShotStatus(this.db, r.shotId);
  }

  private markPod(podId: string, state: 'offline' | 'auth_failed' | 'no_password', error: string) {
    this.db
      .update(pods)
      .set({ state, lastError: error, lastCheckedAt: now() })
      .where(eq(pods.id, podId))
      .run();
  }

  /** Is this a problem with the pod (try another later) rather than with the job? */
  private podProblem(podId: string, e: unknown): boolean {
    if (!(e instanceof ComfyError)) return false;
    if (e.status === 401 || e.status === 403) {
      this.markPod(podId, 'auth_failed', e.message);
      return true;
    }
    if (e.status === undefined || e.status >= 500) {
      this.markPod(podId, 'offline', e.message);
      return true;
    }
    return false;
  }

  private client(podId: string): ComfyClient | undefined {
    const c = clientFor(podRow(this.db, podId));
    if (c instanceof ComfyClient) return c;
    this.markPod(podId, c.state as 'no_password', c.error);
    return undefined;
  }

  private stillActive(id: string, status: string) {
    return jobRow(this.db, id).status === status;
  }

  private async launch(j: JobRow) {
    const podId = j.podId!;
    const client = this.client(podId);
    if (!client) return this.requeue(j.id);
    const w = loadWorkflow(this.db, j.workflowId);
    try {
      const upload = async (f: { sha256: string; filename: string; mime: string }) => {
        const data = await streamToBuffer(this.blobs.read(f.sha256));
        return client.uploadImage(`${f.sha256.slice(0, 16)}${ext(f)}`, data, f.mime);
      };
      const pictures: string[] = [];
      for (const f of j.inputs.pictures) pictures.push(await upload(f));
      const audios: string[] = [];
      for (const f of j.inputs.audios) audios.push(await upload(f));
      if (!this.stillActive(j.id, 'uploading')) return;
      const graph = applyMapping(w.graph, w.mapping, {
        prompt: j.prompt,
        width: j.width,
        height: j.height,
        frames: j.frames ?? undefined,
        seed: j.seed,
        pictures,
        audios,
        batch: w.purpose === 'shot_video' ? undefined : 1,
      });
      const promptId = await client.queuePrompt(graph, CLIENT_ID);
      if (!this.stillActive(j.id, 'uploading')) {
        await client.cancel(promptId).catch(() => {});
        return;
      }
      this.db
        .update(jobs)
        .set({ status: 'running', comfyPromptId: promptId })
        .where(eq(jobs.id, j.id))
        .run();
      if (j.shotId) refreshShotStatus(this.db, j.shotId);
    } catch (e) {
      if (this.podProblem(podId, e)) return this.requeue(j.id);
      finishJob(this.db, j.id, 'failed', { error: (e as Error).message });
    }
  }

  private async poll(j: JobRow) {
    const client = this.client(j.podId!);
    if (!client) return;
    const promptId = j.comfyPromptId!;
    let h;
    try {
      h = await client.history(promptId);
      if (!h) {
        const q = await client.queue();
        if (q.running.includes(promptId) || q.pending.includes(promptId)) return;
        h = await client.history(promptId);
        if (!h) {
          return finishJob(this.db, j.id, 'failed', {
            error: 'The pod no longer knows this job. It may have restarted.',
          });
        }
      }
    } catch (e) {
      // Keep the job: the pod may come back, and the next tick polls again.
      this.podProblem(j.podId!, e);
      return;
    }
    const err = historyError(h);
    if (err) return finishJob(this.db, j.id, 'failed', { error: err });
    if (!h.status?.completed && h.status?.status_str !== 'success') return;

    const w = loadWorkflow(this.db, j.workflowId);
    const files = outputFiles(h, w.mapping.output_node_id);
    if (files.length === 0) {
      return finishJob(this.db, j.id, 'failed', {
        error: 'The workflow finished but saved no files. Check its output node.',
      });
    }
    this.db.update(jobs).set({ status: 'downloading' }).where(eq(jobs.id, j.id)).run();
    try {
      const outputs = [];
      for (const f of files) {
        const { stream, mime } = await client.view(f);
        const { sha256, bytes } = await this.blobs.put(stream);
        ensureBlob(this.db, { sha256, bytes, mime, filename: f.filename });
        outputs.push({ sha256, bytes, mime, filename: f.filename });
      }
      if (!this.stillActive(j.id, 'downloading')) return;
      finishJob(this.db, j.id, 'succeeded', { outputs });
      this.log.info({ job: j.id, files: outputs.length }, 'job finished');
    } catch (e) {
      if (this.stillActive(j.id, 'downloading')) {
        this.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, j.id)).run();
      }
      this.podProblem(j.podId!, e);
    }
  }

  /** Stops a job wherever it is. Best effort on the pod; the job is canceled either way. */
  async cancel(id: string) {
    const r = jobRow(this.db, id);
    finishJob(this.db, id, 'canceled');
    if (r.comfyPromptId && r.podId) {
      const client = this.client(r.podId);
      await client?.cancel(r.comfyPromptId).catch(() => {});
    }
  }
}

async function streamToBuffer(s: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}
