import { inArray, or } from 'drizzle-orm';
import { ACTIVE_JOB_STATUSES, type StudioEvent } from '@studio/shared';
import type { Db } from '../db/index.js';
import { batches, jobs, pods, projects } from '../db/schema.js';

type Listener = (e: StudioEvent) => void;

/**
 * Live updates for GET /events. While anyone listens, it looks at the database every second
 * and sends what changed: job status, pod state, batch state and project edits. Watching the
 * database (instead of every place that writes) means no change can be missed.
 */
export class EventHub {
  private listeners = new Set<Listener>();
  private enders = new Set<() => void>();
  private timer?: NodeJS.Timeout;
  private jobs = new Map<string, string>();
  private pods = new Map<string, string>();
  private batches = new Map<string, string>();
  private projects = new Map<string, string>();
  private primed = false;

  constructor(
    private db: Db,
    private everyMs = 1000,
  ) {}

  /** Listens until the returned function is called; `onEnd` runs if the studio shuts down. */
  subscribe(fn: Listener, onEnd?: () => void): () => void {
    if (this.listeners.size === 0) {
      this.prime();
      this.timer = setInterval(() => this.poll(), this.everyMs);
    }
    this.listeners.add(fn);
    if (onEnd) this.enders.add(onEnd);
    return () => {
      if (onEnd) this.enders.delete(onEnd);
      this.listeners.delete(fn);
      if (this.listeners.size === 0) {
        clearInterval(this.timer);
        this.timer = undefined;
        this.primed = false;
      }
    };
  }

  close() {
    clearInterval(this.timer);
    for (const end of [...this.enders]) end();
    this.enders.clear();
    this.listeners.clear();
  }

  private emit(e: StudioEvent) {
    for (const fn of this.listeners) fn(e);
  }

  /** Remembers how things are now, without sending anything. */
  private prime() {
    this.jobs.clear();
    this.pods.clear();
    this.batches.clear();
    this.projects.clear();
    this.poll();
    this.primed = true;
  }

  /** Sends what changed since the last look (tests call this directly). */
  poll() {
    const send = this.primed;
    const seen = [...this.jobs.keys()];
    const jobRows = this.db
      .select({
        id: jobs.id,
        status: jobs.status,
        projectId: jobs.projectId,
        shotId: jobs.shotId,
        podId: jobs.podId,
        started: jobs.renderStartedAt,
      })
      .from(jobs)
      .where(
        seen.length
          ? or(inArray(jobs.status, [...ACTIVE_JOB_STATUSES, 'staged']), inArray(jobs.id, seen))
          : inArray(jobs.status, [...ACTIVE_JOB_STATUSES, 'staged']),
      )
      .all();
    const live = new Set<string>();
    for (const j of jobRows) {
      const key = `${j.status}|${j.podId ?? ''}|${j.started ? 1 : 0}`;
      if (this.jobs.get(j.id) !== key && send) {
        this.emit({
          type: 'job',
          id: j.id,
          status: j.status,
          project_id: j.projectId ?? null,
          shot_id: j.shotId ?? null,
          pod_id: j.podId ?? null,
        });
      }
      // Finished jobs are reported once, then forgotten.
      if ([...ACTIVE_JOB_STATUSES, 'staged'].includes(j.status as never)) {
        this.jobs.set(j.id, key);
        live.add(j.id);
      }
    }
    for (const id of seen) if (!live.has(id)) this.jobs.delete(id);

    for (const p of this.db
      .select({ id: pods.id, state: pods.state, down: pods.downSince })
      .from(pods)
      .all()) {
      const key = `${p.state}|${p.down ?? ''}`;
      if (this.pods.get(p.id) !== key && send) this.emit({ type: 'pod', id: p.id, state: p.state });
      this.pods.set(p.id, key);
    }
    for (const b of this.db
      .select({ id: batches.id, projectId: batches.projectId, state: batches.state })
      .from(batches)
      .all()) {
      if (this.batches.get(b.id) !== b.state && send)
        this.emit({ type: 'batch', id: b.id, project_id: b.projectId, state: b.state });
      this.batches.set(b.id, b.state);
    }
    for (const p of this.db
      .select({ id: projects.id, updated: projects.updatedAt, rev: projects.revision })
      .from(projects)
      .all()) {
      const key = `${p.updated}|${p.rev}`;
      if (this.projects.get(p.id) !== key && send) this.emit({ type: 'project', id: p.id });
      this.projects.set(p.id, key);
    }
  }
}
