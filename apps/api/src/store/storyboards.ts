import { createHash } from 'node:crypto';
import { desc, eq, inArray, isNull } from 'drizzle-orm';
import {
  isOldLayout,
  type BuildPicture,
  type Shot,
  type ShotStoryboards,
  type Storyboard,
  type StoryboardSummary,
  type UseStoryboardBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assetVersions,
  assets,
  jobs,
  projectAssets,
  projects,
  shots,
  storyboards,
  type TakeFile,
} from '../db/schema.js';
import { badRequest, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { waitingReasons } from './jobmeta.js';
import { joinedSides } from './joins.js';
import { addVersion, fileUrl } from './library.js';
import { jobPicture, pickOutput } from './pictures.js';
import { getShot } from './shots.js';
import { loadWorkflow, projectDefaults } from './workflows.js';

export type StoryboardRow = typeof storyboards.$inferSelect;
type JobRow = typeof jobs.$inferSelect;

/** H3 takes this many reference pictures. */
const MAX_PICTURES = 9;

export function storyboardRow(db: Db, id: string): StoryboardRow {
  const r = db.select().from(storyboards).where(eq(storyboards.id, id)).get();
  if (!r) throw notFound('Storyboard');
  return r;
}

export const storyboardRows = (db: Db, shotId: string) =>
  db
    .select()
    .from(storyboards)
    .where(eq(storyboards.shotId, shotId))
    .orderBy(desc(storyboards.number))
    .all();

const jobIds = (r: StoryboardRow) => r.panels.flatMap((p) => p.job_ids);

/** Every picture job of a shot's storyboards. */
export const storyboardJobIds = (db: Db, shotId: string) =>
  storyboardRows(db, shotId).flatMap(jobIds);

const mark = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const refsMark = (s: Shot) =>
  mark(s.refs.filter((r) => r.role === 'picture').map((r) => [r.asset_id, r.version]));

/** Marks what a storyboard is drawn from: the shot's refs, then its words. */
export const drawnFor = (s: Shot) =>
  `${refsMark(s)}:${mark([s.description, s.staging && [s.staging.action_in, s.staging.camera_in]])}`;

/** Are the shot's pictures still the ones a storyboard's <Subject N> tags count? */
export const sameRefs = (r: StoryboardRow, s: Shot) => r.drawnFor.split(':')[0] === refsMark(s);

function rowsById(db: Db, ids: string[]): Map<string, JobRow> {
  const found = ids.length ? db.select().from(jobs).where(inArray(jobs.id, ids)).all() : [];
  return new Map(found.map((j) => [j.id, j]));
}

/** The take of a panel that goes in the storyboard: the chosen one, else the newest finished. */
function pickOf(p: StoryboardRow['panels'][number], takes: BuildPicture[]): string | null {
  const ready = takes.filter((t) => t.status === 'ready');
  return (ready.find((t) => t.job_id === p.picked) ?? ready.at(-1))?.job_id ?? null;
}

function toDto(db: Db, r: StoryboardRow, shot: Shot): Storyboard {
  const rows = rowsById(db, jobIds(r));
  const reasons = waitingReasons(db, [...rows.values()]);
  const panels = r.panels.map((p) => {
    // Takes removed by a clean up are left out.
    const takes = p.job_ids
      .filter((id) => rows.has(id))
      .map((id) => jobPicture(rows, id, undefined, reasons));
    const { moment, caption, view } = p;
    return { moment, caption, view, takes, picked: pickOf(p, takes) };
  });
  return {
    id: r.id,
    shot_id: r.shotId,
    number: r.number,
    request: r.request,
    panels,
    sheet_url: r.sheet && fileUrl(r.sheet.sha256),
    sheet_current: !!r.sheet && r.sheet.panels.every((p, i) => p.job_id === panels[i]?.picked),
    shot_changed: r.drawnFor !== drawnFor(shot),
    created_at: r.createdAt,
  };
}

/** The picture picked for each panel, or a refusal that names the panels without one. */
export function pickedFiles(db: Db, r: StoryboardRow): (TakeFile & { job_id: string })[] {
  const rows = rowsById(db, jobIds(r));
  const missing: number[] = [];
  const files = r.panels.flatMap((p, i) => {
    const id = pickOf(
      p,
      p.job_ids.filter((x) => rows.has(x)).map((x) => jobPicture(rows, x)),
    );
    const out = id && pickOutput(rows.get(id)!);
    if (!out) return (missing.push(i + 1), []);
    const filename = `storyboard_${r.number}_panel_${i + 1}.${out.filename.split('.').pop() ?? 'png'}`;
    return [{ job_id: id, sha256: out.sha256, filename, mime: out.mime }];
  });
  if (missing.length)
    throw badRequest({
      code: 'PANELS_NOT_READY',
      message: `Panel${missing.length === 1 ? '' : 's'} ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} no finished picture yet.`,
    });
  return files;
}

type Saved = NonNullable<(typeof shots.$inferSelect)['storyboard']>;

/** The merged storyboard a shot follows, if it has one. */
export function inUse(
  db: Db,
  shotId: string,
):
  | { row: StoryboardRow; sheet: NonNullable<StoryboardRow['sheet']>; send: Saved['send'] }
  | undefined {
  const s = db.select({ b: shots.storyboard }).from(shots).where(eq(shots.id, shotId)).get()?.b;
  const row = s && db.select().from(storyboards).where(eq(storyboards.id, s.id)).get();
  return row?.sheet ? { row, sheet: row.sheet, send: s!.send } : undefined;
}

/** A shot made from the end of the one before opens on that take, so no storyboard can set it. */
export const opensOnTake = (db: Db, shot: Shot) => joinedSides(db, shot).after;

export type BoardRef = { file: TakeFile; tag: number };

/** Why the storyboard in use can't go with a render that has `slots` places for pictures. */
function sendProblem(db: Db, shot: Shot, slots: number): string | null {
  const joined = opensOnTake(db, shot);
  if (joined)
    return `${shot.code} opens on the end of ${joined.code}, so its storyboard isn’t used.`;
  const pictures = shot.refs.filter((r) => r.role === 'picture').length;
  if (pictures >= Math.min(MAX_PICTURES, slots))
    return `The storyboard isn’t sent to H3: this shot’s ${pictures} pictures fill every slot of the workflow. Take one off to make room.`;
  return null;
}

/** The storyboard picture that goes with a render, after the shot's own pictures. */
export function boardFor(
  db: Db,
  shot: Shot,
  slots: number,
): { ref?: BoardRef; problem?: string } | undefined {
  const b = inUse(db, shot.id);
  if (!b?.send) return undefined;
  const problem = sendProblem(db, shot, slots);
  if (problem) return { problem };
  const file = {
    sha256: b.sheet.sha256,
    filename: `storyboard_${b.row.number}.jpg`,
    mime: 'image/jpeg',
  };
  return { ref: { file, tag: shot.refs.filter((r) => r.role === 'picture').length + 1 } };
}

/** A prompt with the lines that tell H3 what the storyboard picture is for. */
export function boardPrompt(p: Record<string, string> | null, { tag }: BoardRef) {
  if (!p) return null;
  return withReference(
    p,
    `<Picture ${tag}> is the storyboard of this shot. Its panels, read left to right and top to bottom, are moments of one continuous take in order. The video opens at once as a normal full-screen shot and shows one full-frame view at a time.`,
    `<Picture ${tag}> (appears in [Shot 1]): attribute_transfer - the framing, staging and light of each panel are reached in order by one moving camera; each subject keeps the look of its own reference.`,
  );
}

/** A prompt with one more reference: what it is, and what is kept of it. */
export function withReference(p: Record<string, string>, is: string, keeps: string) {
  // The older layouts have no fields for it, so it goes first, in words.
  if (isOldLayout(p)) {
    const [first, ...rest] = Object.entries(p).filter(([, v]) => v.trim());
    return first ? { ...p, [first[0]]: `${is} ${first[1]}`, ...Object.fromEntries(rest) } : p;
  }
  const add = (k: string, line: string) => [p[k]?.trim(), line].filter(Boolean).join('\n');
  return { ...p, subjects: add('subjects', is), retention: add('retention', keeps) };
}

export function shotStoryboards(db: Db, shotId: string): ShotStoryboards {
  const shot = getShot(db, shotId);
  const used = inUse(db, shotId);
  const id = projectDefaults(db, shot.project_id).effective.shot_video;
  const slots = id ? loadWorkflow(db, id).mapping.pictures.length : MAX_PICTURES;
  return {
    versions: storyboardRows(db, shotId).map((r) => toDto(db, r, shot)),
    in_use: used?.row.id ?? null,
    send: used?.send ?? true,
    send_problem: boardFor(db, shot, slots)?.problem ?? null,
  };
}

/**
 * Saves a merged storyboard in the library, with its panels as views. Merging it again adds a
 * version.
 */
export function shelve(db: Db, id: string) {
  const r = storyboardRow(db, id);
  if (!r.sheet) return;
  const shot = getShot(db, r.shotId);
  const { sha256 } = r.sheet;
  const filename = `storyboard_${r.number}.jpg`;
  const views = r.sheet.panels.map((p, i) => ({ name: `Panel ${i + 1}`, sha256: p.sha256 }));
  if (r.assetId && db.select().from(assets).where(eq(assets.id, r.assetId)).get()) {
    addVersion(
      db,
      r.assetId,
      'storyboard',
      { sha256, bytes: 0, mime: 'image/jpeg', filename },
      views,
    );
    return;
  }
  const assetId = newId('ast');
  const t = now();
  db.transaction((tx) => {
    tx.insert(assets)
      .values({
        ...{ id: assetId, kind: 'storyboard', name: `${shot.title}, storyboard ${r.number}` },
        ...{ notes: '', createdAt: t, updatedAt: t },
      })
      .run();
    tx.insert(assetVersions)
      .values({ assetId, version: 1, sha256, filename, views, createdAt: t })
      .run();
    tx.insert(projectAssets).values({ projectId: shot.project_id, assetId, version: 1 }).run();
    tx.update(storyboards).set({ assetId }).where(eq(storyboards.id, id)).run();
  });
}

/** Puts storyboards merged before the library kept them in it. */
export function shelveMerged(db: Db) {
  for (const r of db.select().from(storyboards).where(isNull(storyboards.assetId)).all())
    if (r.sheet) shelve(db, r.id);
}

/** Every storyboard in the library, and each shot's newest while it is still to be merged. */
export function allStoryboards(db: Db): StoryboardSummary[] {
  const names = new Map(
    db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .all()
      .map((p) => [p.id, p.name]),
  );
  const seen = new Set<string>();
  const rows = db
    .select()
    .from(storyboards)
    .orderBy(desc(storyboards.createdAt), desc(storyboards.number))
    .all()
    .filter((r) => {
      const newest = !seen.has(r.shotId);
      seen.add(r.shotId);
      return r.assetId || newest;
    });
  return rows.map((r) => {
    const shot = getShot(db, r.shotId);
    return {
      ...{ shot_id: shot.id, shot_code: shot.code, shot_title: shot.title },
      ...{ project_id: shot.project_id, project_name: names.get(shot.project_id) ?? '' },
      storyboard: toDto(db, r, shot),
      in_use: inUse(db, shot.id)?.row.id === r.id,
      asset_id: r.assetId,
    };
  });
}

/** Chooses the merged storyboard a shot follows, or none, and whether it goes to H3. */
export function useStoryboard(db: Db, shotId: string, b: UseStoryboardBody): ShotStoryboards {
  getShot(db, shotId);
  if (b.storyboard_id) {
    const row = storyboardRow(db, b.storyboard_id);
    if (row.shotId !== shotId || !row.sheet)
      throw badRequest({
        code: 'STORYBOARD_NOT_MERGED',
        message: 'Merge the panels of this storyboard first.',
      });
  }
  const send = b.send ?? inUse(db, shotId)?.send ?? true;
  const storyboard = b.storyboard_id ? { id: b.storyboard_id, send } : null;
  db.update(shots).set({ storyboard }).where(eq(shots.id, shotId)).run();
  return shotStoryboards(db, shotId);
}

/** Chooses which take of a panel goes in the storyboard. */
export function pickPanel(db: Db, id: string, number: number, jobId: string): ShotStoryboards {
  const r = storyboardRow(db, id);
  const p = r.panels[number - 1];
  const j = p?.job_ids.includes(jobId) && rowsById(db, [jobId]);
  if (!p || !j) throw notFound('Panel picture');
  if (jobPicture(j, jobId).status !== 'ready')
    throw badRequest({ code: 'PANELS_NOT_READY', message: 'That picture is not ready yet.' });
  savePanels(db, id, r.panels.with(number - 1, { ...p, picked: jobId }));
  return shotStoryboards(db, r.shotId);
}

export const savePanels = (db: Db, id: string, panels: StoryboardRow['panels']) =>
  db.update(storyboards).set({ panels }).where(eq(storyboards.id, id)).run();

/** A shot's storyboard in words, for the Director. */
export function describeStoryboard(db: Db, shotId: string): string {
  const all = shotStoryboards(db, shotId);
  const b = all.versions[0];
  if (!b) return '(none)';
  const merged = all.versions.find((v) => v.id === all.in_use);
  const state =
    merged?.id === b.id
      ? b.sheet_current
        ? 'merged, and the prompt follows it'
        : 'merged, but a panel changed since, so it has to be merged again'
      : `not merged yet${merged ? `; the prompt still follows storyboard ${merged.number}` : ''}`;
  return [
    `Storyboard ${b.number}, ${state}.`,
    ...b.panels.map((p, i) => `Panel ${i + 1} (${p.moment}), ${p.caption}: ${p.view}`),
  ].join('\n');
}
