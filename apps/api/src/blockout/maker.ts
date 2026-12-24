import { createReadStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { FILM_FPS, type MakeBlockoutBody } from '@studio/shared';
import type { Db } from '../db/index.js';
import { blockouts, projects } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest, conflict, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { describeLlmError } from '../llm/call.js';
import type { ClientFactory } from '../llm/settings.js';
import { ToolError } from '../llm/tools.js';
import {
  BUSY,
  blockoutRow,
  clipLength,
  followNewest,
  type BlockoutRow,
} from '../store/blockouts.js';
import { ensureBlob } from '../store/library.js';
import { getShot } from '../store/shots.js';
import { drawVideo } from './video.js';
import { drawSize, readScene, retime, writeScene } from './write.js';

type Deps = {
  db: Db;
  llm: ClientFactory;
  blobs: BlobStore;
  dir: string;
  /** The long side of the clips in pixels, when not the usual (tests). */
  long?: number;
};
type Log = { warn: (o: object | string, m?: string) => void };

/**
 * Makes blockouts in the background: the model writes the scene, then the studio draws it. Scenes
 * are written side by side, and drawn one at a time.
 */
export class BlockoutMaker {
  private running = new Map<string, { stop: AbortController; done: Promise<void> }>();
  private drawing: Promise<unknown> = Promise.resolve();

  constructor(
    private deps: Deps,
    private log: Log,
  ) {
    // Nothing is under way when the studio starts, whatever the database says.
    deps.db
      .update(blockouts)
      .set({ status: 'failed', error: 'The studio closed before it was finished.' })
      .where(inArray(blockouts.status, BUSY as BlockoutRow['status'][]))
      .run();
  }

  async stop() {
    for (const r of this.running.values()) r.stop.abort();
    await this.idle();
  }

  /** Resolves once nothing is being made. */
  async idle() {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.done));
  }

  /** Resolves once this one is no longer being made. */
  async settled(id: string) {
    await this.running.get(id)?.done;
  }

  private free(shotId: string) {
    const busy = this.deps.db
      .select({ number: blockouts.number })
      .from(blockouts)
      .where(
        and(
          eq(blockouts.shotId, shotId),
          inArray(blockouts.status, BUSY as BlockoutRow['status'][]),
        ),
      )
      .get();
    if (busy)
      throw conflict({
        code: 'BLOCKOUT_BUSY',
        message: `Blockout ${busy.number} is still being made. Wait for it or stop it first.`,
      });
  }

  /** Starts a new version, from what is asked and what the shot says. */
  make(shotId: string, { request = '', from_id }: MakeBlockoutBody): BlockoutRow {
    const { db } = this.deps;
    const shot = getShot(db, shotId);
    const from = from_id ? blockoutRow(db, from_id) : undefined;
    if (from && (from.shotId !== shotId || !from.scene))
      throw badRequest({ code: 'NOT_A_BLOCKOUT', message: 'Choose a blockout of this shot.' });
    if (from && !request)
      throw badRequest({ code: 'NO_REQUEST', message: 'Say what to change in it.' });
    if (!request && !shot.description.trim())
      throw badRequest({ code: 'NO_REQUEST', message: 'Describe the scene and the camera first.' });
    this.free(shotId);
    const last = db
      .select({ n: blockouts.number })
      .from(blockouts)
      .where(eq(blockouts.shotId, shotId))
      .orderBy(desc(blockouts.number))
      .get();
    const project = db.select().from(projects).where(eq(projects.id, shot.project_id)).get()!;
    const id = newId('blk');
    db.insert(blockouts)
      .values({
        ...{ id, shotId, request, number: (last?.n ?? 0) + 1, status: 'writing' },
        ...{ fromNumber: from?.number ?? null, durationS: shot.duration_s },
        ...{ frameShape: project.frameShape, createdAt: now() },
      })
      .run();
    this.run(id, async (signal) => {
      const made = await writeScene(this.deps, shot, {
        ...{ request, shape: project.frameShape, signal },
        current: from?.scene ? retime(from.scene, from.durationS, shot.duration_s) : undefined,
      });
      this.set(id, { scene: made.scene, info: made.info });
      await this.draw(id, signal);
      followNewest(db, blockoutRow(db, id));
    });
    return blockoutRow(db, id);
  }

  /** Draws a version again at the length its shot has now, without asking the model. */
  fit(id: string): BlockoutRow {
    const { db } = this.deps;
    const row = blockoutRow(db, id);
    if (!row.scene)
      throw badRequest({ code: 'NO_SCENE', message: 'This one has no scene. Make a new one.' });
    this.free(row.shotId);
    const shot = getShot(db, row.shotId);
    const made = readScene(
      retime(row.scene, row.durationS, shot.duration_s),
      shot.duration_s,
      row.frameShape,
    );
    this.set(id, { scene: made.scene, info: made.info, durationS: shot.duration_s });
    this.set(id, { status: 'drawing', progress: 0, error: null });
    this.run(id, (signal) => this.draw(id, signal));
    return blockoutRow(db, id);
  }

  cancel(id: string): BlockoutRow {
    blockoutRow(this.deps.db, id);
    this.running.get(id)?.stop.abort();
    return blockoutRow(this.deps.db, id);
  }

  private set(id: string, patch: Partial<BlockoutRow>) {
    this.deps.db.update(blockouts).set(patch).where(eq(blockouts.id, id)).run();
  }

  private run(id: string, work: (signal: AbortSignal) => Promise<void>) {
    const stop = new AbortController();
    const done = work(stop.signal)
      .catch((e: unknown) => {
        const known = e instanceof ToolError;
        const error = stop.signal.aborted ? 'Stopped.' : known ? e.message : describeLlmError(e);
        if (!stop.signal.aborted) this.log.warn({ err: e, blockout: id }, 'blockout failed');
        this.set(id, { status: 'failed', error });
      })
      .finally(() => this.running.delete(id));
    this.running.set(id, { stop, done });
  }

  private draw(id: string, signal: AbortSignal): Promise<void> {
    this.set(id, { status: 'drawing', progress: 0 });
    const next = this.drawing.then(() => this.drawNow(id, signal));
    this.drawing = next.catch(() => {});
    return next;
  }

  private async drawNow(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const { db, blobs, dir } = this.deps;
    const row = blockoutRow(db, id);
    const shot = getShot(db, row.shotId);
    const { lead_s, frames } = clipLength(db, shot);
    const { st } = readScene(row.scene!, row.durationS, row.frameShape);
    await mkdir(dir, { recursive: true });
    const [color, depth] = ['color', 'depth'].map((k) => path.join(dir, `${id}-${k}.mp4`)) as [
      string,
      string,
    ];
    try {
      let shown = 0;
      await drawVideo(st, {
        ...{ ...drawSize(row.frameShape, this.deps.long), fps: FILM_FPS, frames, lead: lead_s },
        ...{ color, depth, signal },
        onProgress: (p) => {
          if (p - shown < 0.02) return;
          shown = p;
          this.set(id, { progress: p });
        },
      });
      const keep = async (file: string) => {
        const { sha256, bytes } = await blobs.put(createReadStream(file));
        ensureBlob(db, { sha256, bytes, mime: 'video/mp4', filename: path.basename(file) });
        return sha256;
      };
      const [colorSha, depthSha] = [await keep(color), await keep(depth)];
      this.set(id, { status: 'ready', progress: 1, colorSha, depthSha, frames, leadS: lead_s });
    } finally {
      await Promise.all([color, depth].map((f) => rm(f, { force: true })));
    }
  }
}
