import { createHash } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { FILM_FPS, type Blockout, type Shot, type ShotBlockouts } from '@studio/shared';
import { guideTag } from '../comfy/guide.js';
import { frameCount } from '../comfy/mapping.js';
import type { Db } from '../db/index.js';
import { blockouts, shots, type TakeFile } from '../db/schema.js';
import { badRequest, notFound } from '../lib/http.js';
import { heldSeconds } from './joins.js';
import { fileUrl } from './library.js';
import { getShot } from './shots.js';
import { withReference } from './storyboards.js';
import { loadWorkflow, projectDefaults, type LoadedWorkflow } from './workflows.js';

export type BlockoutRow = typeof blockouts.$inferSelect;

export const BUSY = ['writing', 'drawing'];

export function blockoutRow(db: Db, id: string): BlockoutRow {
  const r = db.select().from(blockouts).where(eq(blockouts.id, id)).get();
  if (!r) throw notFound('Blockout');
  return r;
}

const rowsOf = (db: Db, shotId: string) =>
  db
    .select()
    .from(blockouts)
    .where(eq(blockouts.shotId, shotId))
    .orderBy(desc(blockouts.number))
    .all();

const toDto = (r: BlockoutRow): Blockout => ({
  id: r.id,
  shot_id: r.shotId,
  number: r.number,
  request: r.request,
  from_number: r.fromNumber,
  status: r.status,
  progress: r.progress,
  error: r.error,
  summary: r.info?.summary ?? '',
  camera: r.info?.camera ?? [],
  cast: r.info?.cast ?? [],
  notes: r.info?.notes ?? [],
  tips: r.info?.tips ?? [],
  duration_s: r.durationS,
  frames: r.frames,
  video_url: r.colorSha && fileUrl(r.colorSha),
  depth_url: r.depthSha && fileUrl(r.depthSha),
  created_at: r.createdAt,
});

/** How long a shot's next clip is: its own seconds, and the ones it shares with joined takes. */
export function clipLength(db: Db, shot: Shot, workflow?: LoadedWorkflow) {
  const held = heldSeconds(db, shot);
  const id = projectDefaults(db, shot.project_id).effective.shot_video;
  const w = workflow ?? (id ? loadWorkflow(db, id) : undefined);
  const seconds = shot.duration_s + held.start_s + held.end_s;
  // H3's own steps, for a project with no workflow yet.
  const h3 = Math.round((seconds * FILM_FPS) / 17) * 17 + 5;
  return { lead_s: held.start_s, frames: (w && frameCount(w.mapping, seconds)) || h3 };
}

/** The blockout a shot's renders follow, whatever state it is in. */
export function guideRow(db: Db, shotId: string) {
  const g = db.select({ g: shots.guide }).from(shots).where(eq(shots.id, shotId)).get()?.g;
  return g ? db.select().from(blockouts).where(eq(blockouts.id, g.blockout_id)).get() : undefined;
}

export type Guide = { file: TakeFile; tag: number; row: BlockoutRow };

/** The blockout to send with a render, or why it can't be sent. Undefined when none is on. */
export function guideFor(
  db: Db,
  shot: Shot,
  workflow: LoadedWorkflow,
  frames: number | undefined,
): Guide | undefined {
  const row = guideRow(db, shot.id);
  if (!row) return undefined;
  if (row.status !== 'ready' || !row.colorSha)
    throw badRequest({
      code: 'BLOCKOUT_NOT_READY',
      message: BUSY.includes(row.status)
        ? `Blockout ${row.number} is still being drawn. Wait for it, or turn it off as the guide.`
        : `Blockout ${row.number} was not finished. Draw it again, or turn it off as the guide.`,
    });
  const tag = guideTag(workflow.graph);
  if (!tag)
    throw badRequest({
      code: 'BLOCKOUT_WORKFLOW',
      message: `${workflow.name} can’t follow a blockout. That takes a MiniMax H3 reference workflow with room for a video. Choose one, or turn the blockout off as the guide.`,
    });
  const { lead_s } = clipLength(db, shot, workflow);
  const moved =
    Math.abs(lead_s - row.leadS) > 0.01 || Math.abs(shot.duration_s - row.durationS) > 0.01;
  if (moved || (frames !== undefined && row.frames !== frames))
    throw badRequest({
      code: 'BLOCKOUT_LENGTH',
      message: `Blockout ${row.number} was drawn for another length than ${shot.code} has now. Press Fit to the shot under Blockout.`,
    });
  return {
    file: { sha256: row.colorSha, filename: `blockout_${row.number}.mp4`, mime: 'video/mp4' },
    tag,
    row,
  };
}

const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Who each colored figure of a blockout is, by the tags of the pictures sent with it. */
function castWords(
  row: BlockoutRow,
  pictures: { name: string }[],
  unsent: (name: string) => string,
) {
  const names = pictures.map((r) => plain(r.name));
  return (row.info?.cast ?? []).flatMap((c) => {
    const i = names.indexOf(plain(c.name));
    const who = i >= 0 ? `<Subject ${i + 1}>` : unsent(c.name);
    return who ? [`the ${c.color} shape is ${who}`] : [];
  });
}

/** What a picture model is told of a blockout frame sent as `<Picture tag>` with `refs`. */
export function layoutWords(row: BlockoutRow, refs: { name: string }[], tag: number) {
  const who = castWords(row, refs, () => '');
  return {
    is: `<Picture ${tag}> is a plain 3D layout of the target image.${who.length ? ` In it, ${who.join(', ')}.` : ''}`,
    keeps: `<Picture ${tag}> gives the camera's view, the framing, the positions, the sizes and the poses, which are followed exactly. Its plain figures, gray shapes and flat colors become the real people, place and light described here.`,
  };
}

/**
 * The frame of a clip that shows a moment of its shot, like "0 s" or "3 to 5 s" (its middle).
 * Without a time in it, `share` says how far into the shot it is, from 0 to 1.
 */
export function frameAt(row: BlockoutRow, shotSeconds: number, moment: string, share: number) {
  const times = (moment.match(/\d+(?:\.\d+)?/g) ?? []).slice(0, 2).map(Number);
  const at = times.length ? times.reduce((a, b) => a + b, 0) / times.length / shotSeconds : share;
  const frame = Math.round((row.leadS + Math.min(1, at) * row.durationS) * FILM_FPS);
  return row.frames ? Math.min(row.frames - 1, frame) : frame;
}

/** A shot's prompt with the lines that tell H3 what the blockout video is for. */
export function guidePrompt(shot: Shot, { tag, row }: Guide): Record<string, string> | null {
  const p = shot.prompt_sections;
  if (!p) return null;
  const who = castWords(
    row,
    shot.refs.filter((r) => r.role === 'picture'),
    (name) => name,
  );
  const is = `<Video ${tag}> is a plain 3D previsualization of this shot, the reference for its camera movement, framing, positions and timing.${who.length ? ` In it, ${who.join(', ')}.` : ''}`;
  const keeps = `<Video ${tag}> (camera movement, framing, positions and timing): attribute_transfer - the camera path, the framing, where everyone is and when they move are followed; the plain figures, gray shapes and flat colors become the real people, place and light described here.`;
  return withReference(p, is, keeps);
}

/** Marks a prompt, leaving out the lines the studio keeps up to date itself. */
const promptMark = (p: Record<string, string> | null) => {
  const own = ['subjects', 'refmap', 'identity'];
  const words = Object.entries(p ?? {}).filter(([k, v]) => !own.includes(k) && v.trim());
  if (!words.length) return '';
  return createHash('sha256').update(JSON.stringify(words.sort())).digest('hex');
};

/** Is the prompt still the one from before the blockout was chosen? */
export function guidePromptStale(db: Db, shot: Shot): boolean {
  const g = db.select({ g: shots.guide }).from(shots).where(eq(shots.id, shot.id)).get()?.g;
  return !!g?.prompt && g.prompt === promptMark(shot.prompt_sections);
}

/** What the prompt writer is told when a blockout guides the shot. */
export function guideBrief(db: Db, shot: Shot): string {
  const row = guideRow(db, shot.id);
  return row?.status === 'ready' ? (row.info?.brief ?? '') : '';
}

export function shotBlockouts(db: Db, shotId: string): ShotBlockouts {
  const shot = getShot(db, shotId);
  const guide = guideRow(db, shotId);
  let problem: string | null = null;
  const id = projectDefaults(db, shot.project_id).effective.shot_video;
  if (guide && id) {
    try {
      const w = loadWorkflow(db, id);
      guideFor(db, shot, w, clipLength(db, shot, w).frames);
    } catch (e) {
      const d = (e as { detail?: { message?: string } }).detail;
      if (!d?.message) throw e;
      problem = d.message;
    }
  }
  return {
    versions: rowsOf(db, shotId).map(toDto),
    guide_id: guide?.id ?? null,
    guide_problem: problem,
  };
}

/** Turns a blockout on as the guide for a shot's renders, or none. */
export function setGuide(db: Db, shotId: string, id: string | null): ShotBlockouts {
  const shot = getShot(db, shotId);
  if (id) {
    const row = blockoutRow(db, id);
    if (row.shotId !== shotId || row.status !== 'ready')
      throw badRequest({
        code: 'BLOCKOUT_NOT_READY',
        message: 'Choose a finished blockout of this shot.',
      });
    const w = projectDefaults(db, shot.project_id).effective.shot_video;
    if (w && !guideTag(loadWorkflow(db, w).graph))
      throw badRequest({
        code: 'BLOCKOUT_WORKFLOW',
        message: `${loadWorkflow(db, w).name} can’t follow a blockout. That takes a MiniMax H3 reference workflow with room for a video.`,
      });
  }
  const guide = id ? { blockout_id: id, prompt: promptMark(shot.prompt_sections) } : null;
  db.update(shots).set({ guide }).where(eq(shots.id, shotId)).run();
  return shotBlockouts(db, shotId);
}

/** A finished new version takes over from the one that guides its shot now. */
export function followNewest(db: Db, row: BlockoutRow) {
  const now = guideRow(db, row.shotId);
  if (now && now.number < row.number) setGuide(db, row.shotId, row.id);
}
