import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { eq, inArray } from 'drizzle-orm';
import {
  assetKindWords,
  type FrameShape,
  type PanelCount,
  type Shot,
  type ShotStoryboards,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { jobs, projects, storyboards } from '../db/schema.js';
import { attachmentBlock, attachmentStore } from '../lib/attachments.js';
import { badRequest, conflict, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { smallPicture } from '../lib/smallpicture.js';
import type { BlobStore } from '../lib/blobs.js';
import { ffmpeg } from '../render/ffmpeg.js';
import { filesFor, finishJob, queueImageJob } from '../store/jobs.js';
import { ensureBlob } from '../store/library.js';
import { guideShot } from '../store/promptguide.js';
import { getShot } from '../store/shots.js';
import {
  drawnFor,
  inUse,
  opensOnTake,
  pickedFiles,
  sameRefs,
  savePanels,
  storyboardRow,
  storyboardRows,
  useStoryboard,
  type StoryboardRow,
} from '../store/storyboards.js';
import { projectDefaults } from '../store/workflows.js';

/** About 4 megapixels, which H3 Image is tuned for. The sides are multiples of 32. */
const PANEL_SIZE: Record<FrameShape, { width: number; height: number }> = {
  '16:9': { width: 2720, height: 1536 },
  '9:16': { width: 1536, height: 2720 },
  '1:1': { width: 2048, height: 2048 },
  '2.39:1': { width: 3136, height: 1312 },
};

/** The film's exact frame shapes, which the panel sizes come within 1% of. */
const ASPECT: Record<FrameShape, number> = {
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '1:1': 1,
  '2.39:1': 2.39,
};

export type PanelPlan = { moment: string; caption: string; view: string };

const frameShape = (db: Db, projectId: string) =>
  db.select({ f: projects.frameShape }).from(projects).where(eq(projects.id, projectId)).get()!
    .f as FrameShape;

/** The prompt for one panel: who is in which picture, then what the frame shows. */
export function panelPrompt(db: Db, shot: Shot, view: string): string {
  const who = guideShot(db, shot).pictures.map((p, i) => {
    const words = p.exact_words.trim().replace(/[.\s]+$/, '');
    return `<Subject ${i + 1}> is ${assetKindWords(p.kind)} ${p.name} in <Picture ${i + 1}>${words ? `: ${words}` : ''}.`;
  });
  return `${who.join('\n')}\n\n${view.trim()}`;
}

/** Sends one picture of a panel to the pods. */
function drawPanel(db: Db, shot: Shot, number: number, view: string): string {
  const workflowId = projectDefaults(db, shot.project_id).effective.storyboard;
  if (!workflowId)
    throw badRequest({
      code: 'NO_WORKFLOW',
      message: 'Choose a default storyboard workflow in Settings first.',
    });
  return queueImageJob(db, {
    workflowId,
    kind: 'storyboard',
    projectId: shot.project_id,
    prompt: panelPrompt(db, shot, view),
    pictures: filesFor(
      db,
      shot.refs.filter((r) => r.role === 'picture'),
    ),
    size: PANEL_SIZE[frameShape(db, shot.project_id)],
    panel: { shot_id: shot.id, number },
  });
}

/** Why a shot can't have a storyboard now, or undefined. */
export function storyboardBlock(db: Db, shot: Shot): string | undefined {
  const joined = opensOnTake(db, shot);
  if (joined)
    return `${shot.code} is made from the end of ${joined.code}, which already sets how it opens. Write its prompt directly, or give it a cut first.`;
  if (!shot.refs.some((r) => r.role === 'picture'))
    return `${shot.code} has no Picture refs yet. The panels are drawn from them, so add its characters and place first.`;
  return undefined;
}

/** The shot's pictures changed, so the `<Subject N>` tags in the words no longer fit them. */
const shotChanged = (code: string) =>
  conflict({
    code: 'SHOT_CHANGED',
    message: `The pictures on ${code} changed after this storyboard was planned. Plan a new one.`,
  });

/** Starts a new storyboard of a shot. Nothing is drawn until a panel is asked for. */
export function planStoryboard(
  db: Db,
  /** The shot as the panels were written for. */
  shot: Shot,
  panels: PanelPlan[],
  request: string,
): StoryboardRow {
  const at = getShot(db, shot.id);
  const block = storyboardBlock(db, at);
  if (block) throw badRequest({ code: 'NO_STORYBOARD', message: block });
  if (!sameRefs({ drawnFor: drawnFor(shot) }, at)) throw shotChanged(shot.code);
  const id = newId('board');
  db.transaction((tx) => {
    const t = tx as unknown as Db;
    const before = storyboardRows(t, shot.id);
    // Panels of the ones before that no pod has taken yet aren't wanted any more.
    const old = before.flatMap((r) => r.panels.flatMap((p) => p.job_ids));
    if (old.length)
      for (const j of t.select().from(jobs).where(inArray(jobs.id, old)).all())
        if (j.status === 'queued') finishJob(t, j.id, 'canceled');
    t.insert(storyboards)
      .values({
        id,
        shotId: shot.id,
        number: (before[0]?.number ?? 0) + 1,
        request,
        panels: panels.map((p) => ({ ...p, job_ids: [], picked: null })),
        sheet: null,
        drawnFor: drawnFor(at),
        createdAt: now(),
      })
      .run();
  });
  return storyboardRow(db, id);
}

function panelOf(r: StoryboardRow, number: number) {
  const p = r.panels[number - 1];
  if (!p)
    throw badRequest({
      code: 'NO_PANEL',
      message: `Storyboard ${r.number} has ${r.panels.length} panels.`,
    });
  return p;
}

/** Changes what a panel says without drawing it. */
export function rewordPanel(db: Db, id: string, number: number, to: Partial<PanelPlan>) {
  const r = storyboardRow(db, id);
  savePanels(db, id, r.panels.with(number - 1, { ...panelOf(r, number), ...to }));
}

/**
 * Draws one panel, for the first time or again, with new words when given. The newest finished
 * take is used. Returns the job.
 */
export function drawOnePanel(db: Db, id: string, number: number, view?: string): string {
  const r = storyboardRow(db, id);
  const p = panelOf(r, number);
  const shot = getShot(db, r.shotId);
  const block = storyboardBlock(db, shot);
  if (block) throw badRequest({ code: 'NO_STORYBOARD', message: block });
  if (!sameRefs(r, shot)) throw shotChanged(shot.code);
  const words = view?.trim() || p.view;
  const job = drawPanel(db, shot, number, words);
  const next = { ...p, view: words, job_ids: [...p.job_ids, job], picked: null };
  savePanels(db, id, r.panels.with(number - 1, next));
  return job;
}

/** The most H3 video reads of a reference picture, along its short side. */
const SHEET_SHORT_SIDE = 2048;
const GAP = 16;

/**
 * How many panels go in a row, and the size of the merged picture. Six wide panels go two in a
 * row: three would make it wider than the 2.5 to 1 that H3 takes. Sides are multiples of 32.
 */
export function sheetLayout(shape: FrameShape, panels: PanelCount) {
  const columns = panels === 6 && ASPECT[shape] <= 1 ? 3 : 2;
  const rows = panels / columns;
  const ratio = (columns * ASPECT[shape]) / rows;
  const long = (r: number) => Math.round((SHEET_SHORT_SIDE * r) / 32) * 32;
  return ratio >= 1
    ? { columns, rows, width: long(ratio), height: SHEET_SHORT_SIDE }
    : { columns, rows, width: SHEET_SHORT_SIDE, height: long(1 / ratio) };
}

/** Shrinks the pictures into one JPEG of H3's size, left to right and top to bottom. */
export async function mergePictures(files: string[], shape: FrameShape, to: string) {
  const { columns, rows, width, height } = sheetLayout(shape, files.length as PanelCount);
  const w = Math.floor((width - GAP * (columns + 1)) / columns);
  const h = Math.floor((height - GAP * (rows + 1)) / rows);
  const cells = files.map(
    (_, i) =>
      `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},setsar=1,format=rgb24[p${i}]`,
  );
  const put = files.map((_, i) => {
    const x = GAP + (i % columns) * (w + GAP);
    const y = GAP + Math.floor(i / columns) * (h + GAP);
    return `[b${i}][p${i}]overlay=${x}:${y}:format=rgb:eof_action=repeat[b${i + 1}]`;
  });
  const canvas = `color=c=black:s=${width}x${height}:d=1:r=1,format=rgb24[b0]`;
  await ffmpeg(
    [
      ...['-y', ...files.flatMap((f) => ['-i', f])],
      ...['-filter_complex', [canvas, ...cells, ...put].join(';'), '-map', `[b${files.length}]`],
      ...['-frames:v', '1', '-q:v', '2', '-pix_fmt', 'yuvj444p', '-f', 'mjpeg', to],
    ],
    { timeoutMs: 120_000 },
  );
}

/** Merges the picked panels into one picture, which the shot's prompt and renders then follow. */
export async function mergeStoryboard(
  db: Db,
  blobs: BlobStore,
  id: string,
): Promise<ShotStoryboards> {
  const r = storyboardRow(db, id);
  const panels = pickedFiles(db, r);
  const shape = frameShape(db, getShot(db, r.shotId).project_id);
  const to = path.join(os.tmpdir(), `studio-board-${randomBytes(6).toString('hex')}.jpg`);
  try {
    await mergePictures(
      panels.map((p) => blobs.pathOf(p.sha256)),
      shape,
      to,
    );
    const { sha256, bytes } = await blobs.put(createReadStream(to));
    ensureBlob(db, { sha256, bytes, mime: 'image/jpeg', filename: `storyboard_${r.number}.jpg` });
    db.update(storyboards).set({ sheet: { sha256, panels } }).where(eq(storyboards.id, id)).run();
  } finally {
    await rm(to, { force: true });
  }
  return useStoryboard(db, r.shotId, { storyboard_id: id });
}

/** What the prompt writer is told and shown when a shot has a merged storyboard. */
export async function boardBrief(
  db: Db,
  shot: Shot,
): Promise<{ text: string; pictures: ReturnType<typeof attachmentBlock>[] } | undefined> {
  const b = inUse(db, shot.id);
  if (!b || opensOnTake(db, shot)) return undefined;
  const list = b.row.panels.map(
    (p, i) =>
      `Panel ${i + 1} (${p.moment}), ${p.caption}${sameRefs(b.row, shot) ? `: ${p.view}` : ''}`,
  );
  const text = `STORYBOARD. The filmmaker approved a storyboard of this shot. The attached picture shows its ${list.length} panels, read left to right and top to bottom.

- The panels are moments of one continuous take, in order. [Shot 1] opens on exactly the view of panel 1: the same shot size, angle, place in the frame, poses and light. The action and the camera then reach each next panel in turn, and the shot ends on the last one.
- Say how the camera and the subjects get from each panel to the next. Never cut between panels.
- Where the shot's description leaves the framing or staging open, or says it differently, the panels win. Each subject's look still comes from its reference.
- Never mention a storyboard, panels or a grid in the prompt.

${list.join('\n')}`;
  const store = attachmentStore();
  if (!store) return { text, pictures: [] };
  // The merged picture is larger than some models take.
  const small = await smallPicture(store.pathOf(b.sheet.sha256));
  const sha256 = small ? (await store.put(Readable.from([small]))).sha256 : b.sheet.sha256;
  return {
    text,
    pictures: [attachmentBlock({ sha256, name: 'the storyboard', mime: 'image/jpeg' })],
  };
}
