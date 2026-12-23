import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { jobs } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { JOIN_FRAMES } from '@studio/shared';
import { videoOf } from '../store/film.js';
import { checkClip, joinHolds, type JoinedTo } from './clipcheck.js';

type Inputs = typeof jobs.$inferSelect.inputs;
type Log = { warn: (o: object | string, m?: string) => void };

/**
 * Checks finished shot clips in the background, one at a time, and saves what it finds on the
 * job. It looks for clips without a result, so ones made before the check existed (or while the
 * studio was closing) are picked up too. A clip it can't read is tried again after a restart.
 */
export class ClipChecker {
  private timer?: NodeJS.Timeout;
  private working?: Promise<void>;
  private stopped = false;

  constructor(
    private db: Db,
    private blobs: BlobStore,
    private log: Log,
    /** Called when a clip's result is saved. */
    private onChecked: (jobId: string) => void = () => {},
  ) {}

  start(everyMs = 2000) {
    this.db
      .update(jobs)
      .set({ clipCheck: null })
      .where(sql`json_extract(${jobs.clipCheck}, '$.error') IS NOT NULL`)
      .run();
    this.timer = setInterval(() => void this.run(), everyMs);
    void this.run();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.working;
  }

  /** Checks every clip that has no result yet. Overlapping calls share one round. */
  run(): Promise<void> {
    this.working ??= this.round()
      .catch((e) => this.log.warn({ err: e }, 'clip check failed'))
      .finally(() => (this.working = undefined));
    return this.working;
  }

  private async round() {
    while (!this.stopped) {
      const j = this.db
        .select({ id: jobs.id, outputs: jobs.outputs, inputs: jobs.inputs })
        .from(jobs)
        .where(
          and(eq(jobs.kind, 'shot_video'), eq(jobs.status, 'succeeded'), isNull(jobs.clipCheck)),
        )
        .orderBy(asc(jobs.createdAt))
        .limit(1)
        .get();
      if (!j) return;
      const clip = videoOf(j);
      let result: NonNullable<typeof jobs.$inferSelect.clipCheck> = {
        cuts: [],
        bars: [],
        error: null,
      };
      try {
        if (clip) result = { ...(await checkClip(this.blobs.pathOf(clip.sha256))), error: null };
        if (clip && j.inputs.joins) result.joins = await this.joins(clip.sha256, j.inputs.joins);
      } catch (e) {
        this.log.warn({ err: e, job: j.id }, 'could not check the clip');
        result.error = (e as Error).message;
      }
      this.db.update(jobs).set({ clipCheck: result }).where(eq(jobs.id, j.id)).run();
      this.onChecked(j.id);
    }
  }

  /** Compares the frames a joined clip had to keep with the takes they came from. */
  private async joins(sha256: string, { after, before }: NonNullable<Inputs['joins']>) {
    const holds = async (end: 'start' | 'end', jobId?: string, from?: JoinedTo['from']) => {
      const other = jobId && this.db.select().from(jobs).where(eq(jobs.id, jobId)).get();
      const file = other && videoOf(other);
      if (!file || !from) return null;
      const to = { file: this.blobs.pathOf(file.sha256), from };
      return joinHolds(this.blobs.pathOf(sha256), end, to).catch(() => null);
    };
    return {
      after: await holds('start', after?.job_id, (n) => n - after!.drop - JOIN_FRAMES),
      before: await holds('end', before?.job_id, () => before!.skip),
    };
  }
}
