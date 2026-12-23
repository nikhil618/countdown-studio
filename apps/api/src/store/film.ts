import { and, asc, eq, isNotNull } from 'drizzle-orm';
import {
  FILM_FPS,
  MIN_CLIP_S,
  onFrame,
  type Film,
  type FilmShot,
  type TakeReason,
  type TakeRecord,
  type Trim,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { jobs, shots, takeLog } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest } from '../lib/http.js';
import { clipSeconds } from '../render/ffmpeg.js';
import { jobRow, type JobRow } from './jobs.js';
import { fileUrl } from './library.js';
import { getProject } from './projects.js';

export const videoOf = (j: Pick<JobRow, 'outputs'>) =>
  j.outputs.find((o) => o.mime.startsWith('video/'));

/**
 * The project's shots in order, each with the clip it plays: the take in the cut, else its newest
 * take. A shot with neither, or whose clip can't be read, plays as a title card.
 */
export async function getFilm(db: Db, blobs: BlobStore, projectId: string): Promise<Film> {
  const { project, shots: list } = getProject(db, projectId);
  const takes = db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.projectId, projectId),
        eq(jobs.kind, 'shot_video'),
        eq(jobs.status, 'succeeded'),
        isNotNull(jobs.shotId),
      ),
    )
    .orderBy(asc(jobs.createdAt))
    .all();
  const out: FilmShot[] = [];
  for (const s of list) {
    const mine = takes.filter((t) => t.shotId === s.id);
    const take = mine.find((t) => t.id === s.cut_job_id) ?? mine.filter(videoOf).at(-1);
    const file = take && videoOf(take);
    const clip_s = file ? await lengthOf(db, blobs, take, file.sha256) : null;
    const clip =
      take && file && clip_s
        ? {
            job_id: take.id,
            url: fileUrl(file.sha256),
            chosen: take.id === s.cut_job_id,
            clip_s,
            trim_start_s: take.trimStartS,
            trim_end_s: take.trimEndS,
          }
        : null;
    out.push({
      shot_id: s.id,
      code: s.code,
      title: s.title,
      description: s.description,
      takes: mine.length,
      clip,
      length_s: clip
        ? onFrame(clip.clip_s - clip.trim_start_s - clip.trim_end_s)
        : Math.max(1 / FILM_FPS, onFrame(s.duration_s)),
    });
  }
  return {
    project_id: projectId,
    frame_shape: project.frame_shape,
    shots: out,
    length_s: out.reduce((a, s) => a + s.length_s, 0),
    record: takeRecord(db, projectId),
  };
}

/** Clip files never change, so a length is measured once and kept. null: it can't be read. */
async function lengthOf(db: Db, blobs: BlobStore, take: JobRow, sha256: string) {
  if (take.clipS) return take.clipS;
  try {
    const clipS = await clipSeconds(blobs.pathOf(sha256));
    db.update(jobs).set({ clipS }).where(eq(jobs.id, take.id)).run();
    return clipS;
  } catch {
    return null;
  }
}

export async function setTrim(db: Db, blobs: BlobStore, jobId: string, body: Trim): Promise<Trim> {
  const j = jobRow(db, jobId);
  const file = videoOf(j);
  if (j.kind !== 'shot_video' || j.status !== 'succeeded' || !file)
    throw badRequest({ code: 'NOT_A_TAKE', message: 'Only finished takes can be trimmed.' });
  const length = await lengthOf(db, blobs, j, file.sha256);
  if (!length) throw badRequest({ code: 'BAD_CLIP', message: 'The clip file can’t be read.' });
  const trim = { trim_start_s: onFrame(body.trim_start_s), trim_end_s: onFrame(body.trim_end_s) };
  if (length - trim.trim_start_s - trim.trim_end_s < MIN_CLIP_S - 1e-6)
    throw badRequest({
      code: 'TRIMMED_AWAY',
      message: `Leave at least ${MIN_CLIP_S} seconds of the clip.`,
    });
  db.update(jobs)
    .set({ trimStartS: trim.trim_start_s, trimEndS: trim.trim_end_s })
    .where(eq(jobs.id, jobId))
    .run();
  return trim;
}

export function takeRecord(db: Db, projectId: string): TakeRecord {
  const rows = db.select().from(takeLog).where(eq(takeLog.projectId, projectId)).all();
  const chosen = db
    .select({ id: shots.id })
    .from(shots)
    .where(and(eq(shots.projectId, projectId), isNotNull(shots.cutJobId)))
    .all().length;
  const reasons = new Map<TakeReason, number>();
  for (const r of rows)
    if (r.deletedAt && r.reason) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
  return {
    takes: rows.length,
    deleted: rows.filter((r) => r.deletedAt).length,
    shots_chosen: chosen,
    per_chosen_shot: chosen ? Math.round((rows.length / chosen) * 10) / 10 : null,
    gpu_seconds: rows.reduce((a, r) => a + (r.gpuSeconds ?? 0), 0),
    reasons: [...reasons]
      .map(([reason, takes]) => ({ reason, takes }))
      .sort((a, b) => b.takes - a.takes),
  };
}
