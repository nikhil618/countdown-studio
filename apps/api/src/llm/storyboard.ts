import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { eq, inArray } from 'drizzle-orm';
import {
  assetKindWords,
  SHEET_NOTE,
  type FrameShape,
  type PanelCount,
  type Shot,
  type ShotStoryboards,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { jobs, projects, storyboards, type TakeFile } from '../db/schema.js';
import { attachmentBlock, attachmentStore } from '../lib/attachments.js';
import { badRequest, conflict, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { smallPicture } from '../lib/smallpicture.js';
import type { BlobStore } from '../lib/blobs.js';
import { ffmpeg, saveFrame } from '../render/ffmpeg.js';
import { frameAt, guideRow, layoutWords, type BlockoutRow } from '../store/blockouts.js';
import { filesFor, finishJob, queueImageJob } from '../store/jobs.js';
import { ensureBlob } from '../store/library.js';
import { getShot } from '../store/shots.js';
import {
  drawnFor,
  inUse,
  opensOnTake,
  panelBefore,
  pickedFiles,
  sameRefs,
  savePanels,
  storyboardRow,
  storyboardRows,
  useStoryboard,
  type StoryboardRow,
} from '../store/storyboards.js';
import { loadWorkflow, projectDefaults } from '../store/workflows.js';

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

/** What a panel keeps of a reference and what it changes. The picture shows the look itself. */
const KEEPS: Record<string, string> = {
  character:
    'the face, hair, body, clothing and shoes remain, while the pose, the side turned to the camera, the size in the frame and the light change. The plain backdrop is not used',
  scene:
    'the architecture, materials, wear and light remain, while the view follows the camera described here. Any part of it between the camera and the subjects, like bars, a frame or glass, runs whole and unbroken across the image, in front of them',
  prop: 'the shape, materials, colours and markings remain, while the angle, the size in the frame and the light change. The plain backdrop is not used',
};
const KEEPS_OTHER =
  'its look remains, while the angle, the size in the frame and the light change to fit this frame';

/**
 * What one panel sends: only the pictures its words name, since the model puts whatever it is
 * given in the frame, and a prompt in the order MiniMax's own guide asks for: what each picture
 * is, the target image, then what is kept of each. The look isn't repeated in words. The exact
 * words of a place can also name passing things, which would then be drawn in every panel.
 */
export function panelRequest(
  shot: Shot,
  view: string,
  /**
   * What goes with it after the refs: a frame of the blockout the shot follows, then an earlier
   * panel, which is always the last picture.
   */
  { layout, before }: { layout?: BlockoutRow; before?: boolean } = {},
): { prompt: string; refs: Shot['refs'] } {
  const all = shot.refs.filter((r) => r.role === 'picture');
  const named = all.filter((_, i) => view.includes(`<Subject ${i + 1}>`));
  // Words with no tags at all, written by hand: any of them could be meant.
  const refs = named.length ? named : all;
  // Tags count the pictures that are sent.
  const target = view.trim().replace(/<Subject (\d+)>/g, (tag, n: string) => {
    const at = refs.indexOf(all[Number(n) - 1]!);
    return at < 0 ? tag : `<Subject ${at + 1}>`;
  });
  const is = refs.map(
    (r, i) =>
      `${sentenceStart(assetKindWords(r.kind))} ${r.name} in <Picture ${i + 1}> is <Subject ${i + 1}>.${r.sheet ? ` ${SHEET_NOTE}` : ''}`,
  );
  const keeps = refs.map(
    (r, i) => `<Subject ${i + 1}> is partially preserved: ${KEEPS[r.kind] ?? KEEPS_OTHER}.`,
  );
  if (layout) {
    const words = layoutWords(layout, refs, refs.length + 1);
    is.push(words.is);
    keeps.push(words.keeps);
  }
  if (before) {
    const n = refs.length + (layout ? 2 : 1);
    const view = layout
      ? ''
      : ", and so does the camera's view unless the target image is described from somewhere else";
    is.push(`<Picture ${n}> is an earlier frame of the same continuous take.`);
    keeps.push(
      `<Picture ${n}> is partially preserved: the place, the sky, the time of day, the weather, the colour and direction of the light, the clothes and the objects remain exactly as they are in it${view}. Who is in the frame, their poses and what happens are only those described here.`,
    );
  }
  return {
    prompt: `${is.join(' ')}\n\nThe target image is one frame of a film. ${target}\n\n${keeps.join(' ')}`,
    refs,
  };
}

const sentenceStart = (s: string) => s[0]!.toUpperCase() + s.slice(1);

type Layout = { row: BlockoutRow; file: TakeFile };

/** The frame of the blockout the shot follows that shows a panel's moment, if it has one. */
async function panelLayout(
  db: Db,
  shot: Shot,
  r: StoryboardRow,
  number: number,
): Promise<Layout | undefined> {
  const row = guideRow(db, shot.id);
  const store = attachmentStore();
  if (row?.status !== 'ready' || !row.colorSha || !store) return undefined;
  const share = (number - 1) / Math.max(1, r.panels.length - 1);
  const n = frameAt(row, shot.duration_s, panelOf(r, number).moment, share);
  const to = path.join(os.tmpdir(), `studio-layout-${randomBytes(6).toString('hex')}.jpg`);
  try {
    await saveFrame(store.pathOf(row.colorSha), n, to, LAYOUT_WIDTH);
    const { sha256, bytes } = await store.put(createReadStream(to));
    const file = { sha256, filename: `Blockout ${row.number}, frame ${n}`, mime: 'image/jpeg' };
    ensureBlob(db, { ...file, bytes });
    return { row, file };
  } finally {
    await rm(to, { force: true });
  }
}
const LAYOUT_WIDTH = 1920;

/** Sends one picture of a panel to the pods, drawn from the layout and the panel before it too. */
function drawPanel(
  db: Db,
  shot: Shot,
  r: StoryboardRow,
  number: number,
  view: string,
  frame?: Layout,
): string {
  const workflowId = projectDefaults(db, shot.project_id).effective.storyboard;
  if (!workflowId)
    throw badRequest({
      code: 'NO_WORKFLOW',
      message: 'Choose a default storyboard workflow in Settings first.',
    });
  const room =
    loadWorkflow(db, workflowId).mapping.pictures.length - panelRequest(shot, view).refs.length;
  const layout = room > 0 ? frame : undefined;
  const before = room > (layout ? 1 : 0) ? panelBefore(db, r, number) : undefined;
  const { prompt, refs } = panelRequest(shot, view, { layout: layout?.row, before: !!before });
  const file = before && 'file' in before ? [before.file] : [];
  const after = before && 'after' in before ? { after: before.after } : {};
  return queueImageJob(db, {
    workflowId,
    kind: 'storyboard',
    projectId: shot.project_id,
    prompt,
    pictures: [...filesFor(db, refs), ...(layout ? [layout.file] : []), ...file],
    size: PANEL_SIZE[frameShape(db, shot.project_id)],
    panel: { shot_id: shot.id, number, ...after },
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
export async function drawOnePanel(
  db: Db,
  id: string,
  number: number,
  view?: string,
): Promise<string> {
  const start = storyboardRow(db, id);
  const layout = await panelLayout(db, getShot(db, start.shotId), start, number);
  // Read again, as other panels can be drawn meanwhile.
  const r = storyboardRow(db, id);
  const p = panelOf(r, number);
  const shot = getShot(db, r.shotId);
  const block = storyboardBlock(db, shot);
  if (block) throw badRequest({ code: 'NO_STORYBOARD', message: block });
  if (!sameRefs(r, shot)) throw shotChanged(shot.code);
  const words = view?.trim() || p.view;
  const job = drawPanel(db, shot, r, number, words, layout);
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
