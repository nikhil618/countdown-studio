import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  ACTIVE_JOB_STATUSES,
  FILM_FPS,
  JOIN_FRAMES,
  MIN_CLIP_S,
  onFrame,
  soundShift,
  flashSize,
  upscalable,
  type ClipUpscale,
  type Film,
  type FrameShape,
  type Job,
  type JobStatus,
  type FilmClip,
  type FilmShot,
  type TakeReason,
  type TakeRecord,
  type Trim,
  type UpscaleBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { jobs, shots, takeLog, type EndTake, type StartTake } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest, conflict } from '../lib/http.js';
import { clipSeconds } from '../render/ffmpeg.js';
import { jobRow, setCut, upscalePlan, upscaleTake, type JobRow } from './jobs.js';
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
  const upscales = new Map(
    db
      .select()
      .from(jobs)
      .where(and(eq(jobs.projectId, projectId), eq(jobs.kind, 'upscale')))
      .orderBy(asc(jobs.createdAt))
      .all()
      .map((u) => [u.upscaleOf, u]),
  );
  /** The bigger copy has the same frames and sound, so everything else still fits it. */
  const biggerOf = (take: JobRow) => {
    const u = upscales.get(take.id);
    return u?.status === 'succeeded' ? videoOf(u) : undefined;
  };
  const out: FilmShot[] = [];
  const joins: (JobRow['inputs']['joins'] | undefined)[] = [];
  for (const s of list) {
    const mine = takes.filter((t) => t.shotId === s.id);
    const take = mine.find((t) => t.id === s.cut_job_id) ?? mine.filter(videoOf).at(-1);
    const file = take && videoOf(take);
    const clip_s = file ? await lengthOf(db, blobs, take, file.sha256) : null;
    const clip =
      take && file && clip_s
        ? {
            job_id: take.id,
            url: fileUrl((biggerOf(take) ?? file).sha256),
            ...(biggerOf(take) && { upscaled: true }),
            ...(biggerOf(take) &&
              !flashSize(upscales.get(take.id)!, project.frame_shape) && { qhd: true }),
            upscale: clipUpscale(db, take, upscales.get(take.id), project.frame_shape),
            chosen: take.id === s.cut_job_id,
            clip_s,
            trim_start_s: take.trimStartS,
            trim_end_s: take.trimEndS,
            own_trim: { trim_start_s: take.trimStartS, trim_end_s: take.trimEndS },
            sound_shift_s: 0,
            join_start: null,
            join_end: null,
          }
        : null;
    const latest = await latestPlayable(db, blobs, mine);
    joins.push(clip ? take!.inputs.joins : undefined);
    out.push({
      shot_id: s.id,
      code: s.code,
      title: s.title,
      description: s.description,
      takes: mine.length,
      clip,
      ...(latest &&
        latest.id !== s.cut_job_id && {
          latest: { job_id: latest.id, draft: !!latest.inputs.draft },
        }),
      length_s: Math.max(1 / FILM_FPS, onFrame(s.duration_s)),
    });
  }
  trimJoins(out, joins);
  for (const s of out) if (s.clip) s.length_s = playedLength(s.clip);
  return {
    project_id: projectId,
    frame_shape: project.frame_shape,
    shots: out,
    length_s: out.reduce((a, s) => a + s.length_s, 0),
    record: takeRecord(db, projectId),
  };
}

/** The newest of a shot's takes, given oldest first, whose clip can be read. */
async function latestPlayable(db: Db, blobs: BlobStore, takes: JobRow[]) {
  for (const t of takes.toReversed()) {
    const file = videoOf(t);
    if (file && (await lengthOf(db, blobs, t, file.sha256))) return t;
  }
  return undefined;
}

/** Puts every shot's newest take in the cut. Shots without a take that plays stay as they are. */
export async function cutLatest(db: Db, blobs: BlobStore, projectId: string): Promise<Film> {
  const film = await getFilm(db, blobs, projectId);
  db.transaction((tx) => {
    for (const s of film.shots)
      if (s.latest) setCut(tx as unknown as Db, s.shot_id, s.latest.job_id);
  });
  return getFilm(db, blobs, projectId);
}

function clipUpscale(
  db: Db,
  take: JobRow,
  made: JobRow | undefined,
  shape: FrameShape,
): ClipUpscale {
  if (made?.status === 'succeeded') return { state: 'full', note: null };
  if (made && ACTIVE_JOB_STATUSES.includes(made.status as JobStatus))
    return { state: 'busy', note: null };
  const flash = !!videoOf(take) && !!flashSize(take, shape);
  const failed = made?.status === 'failed' ? made.error : null;
  try {
    upscalePlan(db, take, shape);
    return { state: 'can', note: failed, flash };
  } catch (e) {
    const d = (e as { detail?: { code?: string; message?: string } }).detail;
    if (!d?.code) throw e;
    if (d.code === 'BIG_ENOUGH') return { state: 'full', note: null };
    return { state: 'cannot', note: failed ?? d.message ?? d.code, flash };
  }
}

/**
 * Upscales every clip the film plays that isn't full HD yet. A clip made from another comes after
 * it and waits for its copy, so joined shots still play as one take.
 */
export async function upscaleFilm(
  db: Db,
  blobs: BlobStore,
  projectId: string,
  body: UpscaleBody = {},
): Promise<Job[]> {
  const withFlash = !!body.method && body.method !== 'h3';
  const film = await getFilm(db, blobs, projectId);
  const can = new Set(
    film.shots.flatMap(({ clip }) =>
      clip?.upscale && upscalable(clip.upscale, withFlash) ? clip.job_id : [],
    ),
  );
  if (!can.size)
    throw conflict({
      code: 'NOTHING_TO_UPSCALE',
      message: 'Every clip that can be upscaled is done or on its way.',
    });
  const order = new Set<string>();
  const seen = new Set<string>();
  const visit = (id: string | undefined) => {
    if (!id || !can.has(id) || seen.has(id)) return;
    seen.add(id);
    const { joins } = jobRow(db, id).inputs;
    visit(joins?.after?.job_id);
    visit(joins?.before?.job_id);
    order.add(id);
  };
  for (const id of can) visit(id);
  return db.transaction((tx) => [...order].map((id) => upscaleTake(tx as unknown as Db, id, body)));
}

/** The project's upscales that haven't finished. */
export const activeUpscales = (db: Db, projectId: string) =>
  db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.projectId, projectId),
        eq(jobs.kind, 'upscale'),
        inArray(jobs.status, ACTIVE_JOB_STATUSES),
      ),
    )
    .all()
    .map((j) => j.id);

const playedLength = (c: FilmClip) =>
  Math.max(1 / FILM_FPS, onFrame(c.clip_s - c.trim_start_s - c.trim_end_s));

export const framesOf = (clipS: number) => Math.round(clipS * FILM_FPS);

/** What a clip's sound skips when it carries on from a take of `frames` frames. */
export const startShift = (after: StartTake, frames: number) =>
  soundShift(after.clip ? null : frames - after.drop - JOIN_FRAMES);
/** What a take's sound skips when a clip of `frames` frames was made to run into it. */
export const endShift = (before: EndTake, frames: number) =>
  0 - soundShift(before.clip ? null : before.skip, frames - JOIN_FRAMES);

/**
 * Cuts one copy of the frames two joined clips share, so they play as one take. A clip whose
 * other half is gone still leaves out the frames it shared: they belong to a take not in the film.
 */
function trimJoins(film: FilmShot[], joins: (JobRow['inputs']['joins'] | undefined)[]) {
  const s = (frames: number) => frames / FILM_FPS;
  film.forEach(({ clip }, i) => {
    const { after, before } = joins[i] ?? {};
    if (!clip) return;
    // A shot put in before this one can end on it: that join is the newer one.
    if (after && clip.join_start !== 'joined') {
      const prev = film[i - 1]?.clip;
      const fits = prev?.job_id === after.job_id;
      clip.join_start = fits ? 'joined' : 'stale';
      clip.trim_start_s = fits ? s(JOIN_FRAMES) : Math.max(clip.trim_start_s, s(JOIN_FRAMES));
      if (fits) {
        prev.join_end = 'joined';
        clip.sound_shift_s = startShift(after, framesOf(prev.clip_s));
        prev.trim_end_s = s(after.drop);
      }
    }
    if (before) {
      const next = film[i + 1]?.clip;
      const fits = next?.job_id === before.job_id;
      // The clip after it can have been made from this very take: that join is the newer one.
      if (joins[i + 1]?.after?.job_id === clip.job_id) return;
      clip.join_end = fits ? 'joined' : 'stale';
      clip.trim_end_s = fits ? s(JOIN_FRAMES) : Math.max(clip.trim_end_s, s(JOIN_FRAMES));
      if (fits) {
        next.join_start = 'joined';
        next.sound_shift_s = endShift(before, framesOf(clip.clip_s));
        next.trim_start_s = s(before.skip);
      }
    }
  });
}

/** Clip files never change, so a length is measured once and kept. null: it can't be read. */
export async function lengthOf(db: Db, blobs: BlobStore, take: JobRow, sha256: string) {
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
