import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUILD_VIEWS,
  FULL_SHEET,
  LOOK_NAME,
  MAX_BUILD_REFS,
  assetNamed,
  type AssetBuild,
  type Attachment,
  type BuildKind,
  type BuildRef,
  type PromptPurpose,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assetBuilds,
  assets,
  assetVersions,
  type AssetPicture,
  blobs,
  jobs,
  projectAssets,
  projects,
  workflows,
} from '../db/schema.js';
import { modelFiles, triggerWord, type ComfyGraph } from '../comfy/graph.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { attachmentStore } from '../lib/attachments.js';
import { newId } from '../lib/ids.js';
import { ffmpeg } from '../render/ffmpeg.js';
import { finishJob, queueImageJob } from '../store/jobs.js';
import { waitingReasons } from '../store/jobmeta.js';
import { jobPicture, pickOutput } from '../store/pictures.js';
import {
  addedViews,
  addPicture,
  addVersion,
  bringVoices,
  checkViewName,
  ensureBlob,
  getAsset,
  importAsset,
  listAssets,
  patchAsset,
} from '../store/library.js';
import { projectAssetList } from '../store/projects.js';
import { systemPrompt } from '../store/prompts.js';
import { globalDefaults, loadWorkflow, projectDefaults } from '../store/workflows.js';
import { getLlmSettings, type ClientFactory } from './settings.js';
import {
  toolChat,
  toolSchema,
  withUserMessage,
  type MessageParam,
  type ToolAnswer,
  type ToolParam,
} from './toolchat.js';
import { writeViews } from './viewwriter.js';

type Row = typeof assetBuilds.$inferSelect;
export type BuilderDeps = { db: Db; llm: ClientFactory; kick: () => void };

const OPTIONS = 2;
const MAX_STEPS = 6;
const busy = new Set<string>();
/** Is the builder still answering in this build? */
export const buildBusy = (id: string) => busy.has(id);

const PURPOSE: Record<BuildKind, PromptPurpose> = {
  character: 'asset_character',
  scene: 'asset_scene',
  prop: 'asset_prop',
};

function row(db: Db, id: string): Row {
  const r = db.select().from(assetBuilds).where(eq(assetBuilds.id, id)).get();
  if (!r) throw notFound('Asset build');
  return r;
}

const update = (db: Db, id: string, patch: Partial<Row>) =>
  db
    .update(assetBuilds)
    .set({ ...patch, updatedAt: now() })
    .where(eq(assetBuilds.id, id))
    .run();

type JobRow = typeof jobs.$inferSelect;

function jobRows(db: Db, ids: string[]): Map<string, JobRow> {
  const rows = ids.length ? db.select().from(jobs).where(inArray(jobs.id, ids)).all() : [];
  return new Map(rows.map((j) => [j.id, j]));
}

export function buildDto(db: Db, r: Row): AssetBuild {
  const ids = [
    ...r.rounds.flatMap((x) => x.job_ids),
    ...(r.look ? [r.look.job_id] : []),
    ...r.views.map((v) => v.job_id),
  ];
  const rows = jobRows(db, ids);
  const reasons = waitingReasons(db, [...rows.values()]);
  const pic = (id: string, output?: string) => jobPicture(rows, id, output, reasons);
  return {
    id: r.id,
    project_id: r.projectId,
    kind: r.kind as BuildKind,
    name: r.name,
    exact_words: r.exactWords,
    description: r.look?.description ?? r.rounds.at(-1)?.description ?? '',
    edit_asset_id: r.editAssetId,
    view_name: r.viewName,
    refs: r.refs.map(({ sha256, name, asset_id, picture, keep }) => ({
      ...{ sha256, name, asset_id, picture, keep },
      url: `/api/files/${sha256}`,
    })),
    ref_room: refRoom(db, r),
    trigger_word: loraWord(db, r),
    chat: r.log,
    rounds: r.rounds.map((x) => ({
      note: x.note,
      prompt: x.prompt,
      description: x.description ?? '',
      options: x.job_ids.map((id) => pic(id)),
    })),
    look: r.look ? { ...pic(r.look.job_id), prompt: r.look.prompt } : null,
    views: r.views.map((v) => ({
      ...pic(v.job_id, v.output),
      name: v.name,
      accepted: v.accepted,
      note: v.note ?? '',
      extra: !!v.ask,
    })),
    hold_views: r.holdViews,
    views_changed: viewsChanged(db, r),
    more_views: moreViews(db, r),
    edit_from_current: r.editFromCurrent,
    saved_asset_id: r.savedAssetId,
    running: busy.has(r.id),
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

export const getBuild = (db: Db, id: string) => buildDto(db, row(db, id));

export function listBuilds(db: Db, projectId?: string, assetId?: string) {
  return db
    .select()
    .from(assetBuilds)
    .where(
      and(
        projectId
          ? or(eq(assetBuilds.projectId, projectId), isNull(assetBuilds.projectId))
          : undefined,
        // The builds that made a library asset, or a version of it.
        assetId
          ? or(eq(assetBuilds.savedAssetId, assetId), eq(assetBuilds.editAssetId, assetId))
          : undefined,
      ),
    )
    .orderBy(desc(assetBuilds.updatedAt))
    .limit(100)
    .all()
    .map((r) => buildDto(db, r));
}

const greeting = (kind: BuildKind, name: string) =>
  `Describe the ${kind}${name ? ` ${name}` : ''} and I’ll make ${OPTIONS} options to choose from.`;

export function createBuild(
  db: Db,
  b: {
    kind: BuildKind;
    name: string;
    project_id?: string;
    edit_asset_id?: string;
    edit_from_current?: boolean;
    view_name?: string;
    hold_views?: boolean;
  },
) {
  if (b.project_id && !db.select().from(projects).where(eq(projects.id, b.project_id)).get())
    throw notFound('Project');
  let name = b.name;
  let words = '';
  let first = greeting(b.kind, name);
  if (b.view_name && !b.edit_asset_id)
    throw badRequest('Say which library asset the picture is for.');
  if (b.edit_asset_id) {
    const a = getAsset(db, b.edit_asset_id);
    if (a.kind !== b.kind) throw badRequest('That asset is a different kind.');
    name ||= a.name;
    words = a.exact_words;
    if (b.view_name) checkViewName(a, b.view_name);
    first = b.view_name
      ? `This adds a picture called ${b.view_name} to ${a.name}. Say what is different in it. I’ll make ${OPTIONS} options from ${a.name}’s current picture, and everything ${a.name} has now stays.`
      : b.edit_from_current === false
        ? `Let’s redo ${a.name} from scratch. Describe the new look and I’ll make ${OPTIONS} options; saving makes it a new version of ${a.name}.`
        : `This is ${a.name} as it is now. What should change? I’ll make ${OPTIONS} new options and keep the rest the same.`;
  }
  const id = newId('build');
  const t = now();
  db.insert(assetBuilds)
    .values({
      id,
      projectId: b.project_id ?? null,
      kind: b.kind,
      name,
      exactWords: words,
      editAssetId: b.edit_asset_id ?? null,
      viewName: b.view_name ?? null,
      editFromCurrent: !!b.view_name || b.edit_from_current !== false,
      holdViews: b.hold_views ?? false,
      messages: [],
      log: [{ you: false, text: first }],
      rounds: [],
      look: null,
      views: [],
      createdAt: t,
      updatedAt: t,
    })
    .run();
  return getBuild(db, id);
}

export function patchBuild(
  db: Db,
  id: string,
  b: {
    kind?: BuildKind;
    name?: string;
    exact_words?: string;
    view_name?: string;
    hold_views?: boolean;
    refs?: BuildRef[];
  },
) {
  const r = row(db, id);
  if (b.view_name !== undefined && b.view_name !== r.viewName) {
    if (r.viewName === null) throw badRequest('This build does not add a picture.');
    notSaved(r);
    if (b.view_name && r.editAssetId) checkViewName(getAsset(db, r.editAssetId), b.view_name);
    update(db, id, { viewName: b.view_name });
  }
  if (b.refs) setRefs(db, id, b.refs);
  if (b.hold_views !== undefined && b.hold_views !== r.holdViews) {
    update(db, id, { holdViews: b.hold_views });
    if (!r.look && !r.savedAssetId) {
      // Views asked for one by one stay. The usual ones join them, or go again.
      const own = r.views.filter((v) => v.ask || v.note);
      if (b.hold_views && r.rounds.length) addUsualViews(db, id);
      if (!b.hold_views) {
        for (const v of r.views) if (!own.includes(v)) retire(db, v.job_id);
        update(db, id, { views: own });
      }
    }
  }
  if (b.kind && b.kind !== r.kind) {
    // A build only changes kind while nothing has been said or made in it.
    if (r.rounds.length || r.editAssetId || r.log.some((m) => m.you))
      throw conflict({ code: 'BUILD_STARTED', message: 'Start a new build to make another kind.' });
    update(db, id, {
      kind: b.kind,
      log: [{ you: false, text: greeting(b.kind, b.name ?? r.name) }],
    });
  }
  update(db, id, {
    ...(b.name !== undefined && { name: b.name }),
    ...(b.exact_words !== undefined && { exactWords: b.exact_words }),
  });
  return getBuild(db, id);
}

/** Saves the reference pictures, keeping what is already known of the ones that stay. */
function setRefs(db: Db, id: string, refs: BuildRef[]) {
  const r = row(db, id);
  notSaved(r);
  if (new Set(refs.map((x) => x.sha256)).size < refs.length)
    throw badRequest({ code: 'SAME_PICTURE', message: 'That picture is already a reference.' });
  for (const x of refs) {
    const blob = db.select().from(blobs).where(eq(blobs.sha256, x.sha256)).get();
    if (!blob?.mime.startsWith('image/'))
      throw badRequest({
        code: 'FILE_MISSING',
        message: `The picture of ${x.name} is not stored any more. Add it again.`,
      });
  }
  update(db, id, {
    refs: refs.map((x) => {
      const was = r.refs.find((y) => y.sha256 === x.sha256 && y.picture === x.picture);
      return { ...x, ...(was?.front && { front: was.front }), ...(was?.told && { told: true }) };
    }),
  });
}

function defaultsFor(db: Db, r: Row) {
  return r.projectId ? projectDefaults(db, r.projectId).effective : globalDefaults(db);
}

function workflowFor(db: Db, r: Row): string {
  const kind = r.kind as BuildKind;
  const id = defaultsFor(db, r)[kind];
  if (!id) {
    throw badRequest({
      code: 'NO_WORKFLOW',
      message: `Choose a default ${kind} workflow in Settings first.`,
    });
  }
  return id;
}

/**
 * The workflow that makes a character's reference sheets in one run, when one is chosen in
 * Settings. Without it, views are made one by one with the look workflow.
 */
function sheetWorkflowFor(db: Db, r: Row): string | null {
  return r.kind === 'character' ? (defaultsFor(db, r).character_views ?? null) : null;
}

/** Views a sheet workflow makes, by output name. */
const SHEET_VIEWS = [
  { name: 'Turnaround', output: 'turnaround' },
  { name: 'Bust', output: 'bust' },
  { name: 'Face', output: 'face' },
  { name: FULL_SHEET, output: 'full_sheet' },
];

/** The character workflow's own views first, always in the same order, then the extras. */
const inSheetOrder = (views: ViewRow[]) => {
  const at = (v: ViewRow) => {
    const i = SHEET_VIEWS.findIndex((x) => x.output === v.output);
    return i < 0 ? SHEET_VIEWS.length : i;
  };
  return [...views].sort((a, b) => at(a) - at(b));
};

/** Can this character views workflow make that output? Older and custom ones make fewer. */
const sheetMakes = (db: Db, workflowId: string, output: string) =>
  loadWorkflow(db, workflowId).mapping.outputs.some((o) => o.name === output);

/** The picture a job made, as an input for the next job. */
function outputRef(db: Db, jobId: string, name: string, output?: string) {
  const j = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
  const out = j && j.status === 'succeeded' ? pickOutput(j, output) : undefined;
  if (!out || !out.mime.startsWith('image/'))
    throw conflict({ code: 'NOT_READY', message: 'That picture is not ready yet.' });
  return {
    sha256: out.sha256,
    filename: `${name}.${out.filename.split('.').pop() ?? 'png'}`,
    mime: out.mime,
  };
}

/** How much of a cover that shows several figures, from its left edge, is the front one. */
const FRONT_SHARE: Record<string, number> = { [FULL_SHEET]: 0.23, Turnaround: 1 / 3 };

const currentVersion = (db: Db, assetId: string) =>
  db
    .select({ v: assetVersions, mime: blobs.mime })
    .from(assetVersions)
    .innerJoin(
      assets,
      and(eq(assets.id, assetVersions.assetId), eq(assets.currentVersion, assetVersions.version)),
    )
    .innerJoin(blobs, eq(blobs.sha256, assetVersions.sha256))
    .where(eq(assets.id, assetId))
    .get();

/** The asset being edited, as the starting picture for new options. */
function editRef(db: Db, r: Row) {
  if (!r.editAssetId || !r.editFromCurrent) return [];
  const cur = currentVersion(db, r.editAssetId);
  if (!cur) return [];
  const { sha256, frontSha256, filename } = cur.v;
  if (frontSha256) return [{ sha256: frontSha256, filename: 'front.png', mime: 'image/png' }];
  return [{ sha256, filename, mime: cur.mime }];
}

/** How many reference pictures the build's picture workflow has room for, besides a redo's own. */
function refRoom(db: Db, r: Row): number | null {
  const id = defaultsFor(db, r)[r.kind as BuildKind];
  if (!id) return null;
  const slots = loadWorkflow(db, id).mapping.pictures.length;
  return Math.min(MAX_BUILD_REFS, Math.max(0, slots - editRef(db, r).length));
}

/** The word the chosen workflow adds to every prompt for its LoRA. */
function loraWord(db: Db, r: Row): string | null {
  const id = defaultsFor(db, r)[r.kind as BuildKind];
  return id ? triggerWord(loadWorkflow(db, id).graph) : null;
}

/** Keeps the chat's model from adding a trigger word that the workflow adds by itself. */
function loraState(db: Db, r: Row): string {
  const word = loraWord(db, r);
  return word
    ? `\n[The ${r.kind} workflow loads a LoRA and puts its trigger word, ${word}, before every prompt by itself. Never write a trigger word in "prompt" or in the exact words, and take out one that is there. If the filmmaker asks for one, say that ${word} is already added.]`
    : '';
}

/** Cuts the front figure out of a sheet of several and stores it. Undefined if it can't be read. */
async function frontFigure(db: Db, sha: string, share: number): Promise<string | undefined> {
  const store = attachmentStore();
  if (!store) return undefined;
  const dir = await mkdtemp(path.join(tmpdir(), 'studio-front-'));
  try {
    const to = path.join(dir, 'front.png');
    const crop = `crop=iw*${share}:ih:0:0`;
    await ffmpeg(['-y', '-i', store.pathOf(sha), '-vf', crop, '-frames:v', '1', to], {
      timeoutMs: 60_000,
    });
    const { sha256, bytes } = await store.put(createReadStream(to));
    ensureBlob(db, { sha256, bytes, mime: 'image/png', filename: 'front.png' });
    return sha256;
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Cuts the front figure out of references that are sheets, for the same reason as `cutFront`. */
async function cutRefs(db: Db, id: string) {
  for (const x of row(db, id).refs) {
    const share = FRONT_SHARE[x.picture];
    if (!share || x.front) continue;
    const front = await frontFigure(db, x.sha256, share);
    // Read again: the list may have changed while it was being cut.
    if (front)
      update(db, id, {
        refs: row(db, id).refs.map((y) =>
          y.sha256 === x.sha256 && y.picture === x.picture ? { ...y, front } : y,
        ),
      });
  }
}

type Ref = Row['refs'][number];

/** The file a reference sends. */
function refFile(db: Db, x: Ref) {
  if (x.front) return { sha256: x.front, filename: 'front.png', mime: 'image/png' };
  const mime = db.select().from(blobs).where(eq(blobs.sha256, x.sha256)).get()?.mime;
  const ext = mime?.split('/')[1] ?? 'png';
  return { sha256: x.sha256, filename: `reference.${ext}`, mime: mime ?? 'image/png' };
}

/** The same picture, for the chat's model to look at. */
const refShown = (db: Db, x: Ref) => {
  const f = refFile(db, x);
  return { sha256: f.sha256, name: x.name, mime: f.mime as Attachment['mime'], small: true };
};

/** The picture a build adds to, for the chat's model to look at. */
const currentShown = (db: Db, r: Row) =>
  (r.viewName === null ? [] : editRef(db, r)).map((f) => ({
    ...{ sha256: f.sha256, name: r.name, small: true },
    mime: f.mime as Attachment['mime'],
  }));

/** The first `<Picture N>` tag that is a reference: a redo's own picture comes before them. */
const firstRef = (db: Db, r: Row) => editRef(db, r).length + 1;

/** Tells the chat's model which pictures the picture model gets, and by which tag. */
function refsState(db: Db, r: Row): string {
  if (!r.refs.length) return r.rounds.length ? '\n[No reference pictures.]' : '';
  const at = firstRef(db, r);
  const list = r.refs.map((x, i) => {
    const what = x.asset_id
      ? `${x.name}, from the library`
      : `a picture the filmmaker added (${x.name})`;
    return `<Picture ${at + i}> is ${what}${x.keep ? `. What the filmmaker wants from it: ${x.keep}` : ''}`;
  });
  return `\n[Reference pictures the picture model sees with the next options: ${list.join('; ')}. In make_looks, say in "references" what to take from each, by its tag, and keep the tags out of "prompt".]`;
}

/**
 * What goes in front of a look's prompt when it is made from pictures: what each one is, and what
 * the new picture takes from it. `how` is the chat model's own words; a picture it says nothing
 * about gets the filmmaker's, or the usual ones.
 */
function pictureWords(db: Db, r: Row, refs: Ref[], how = ''): string {
  const out: string[] = [];
  const at = firstRef(db, r);
  if (at > 1 && r.viewName !== null)
    out.push(
      `<Picture 1> shows the same ${r.kind} as the target image. It is partially preserved: its identity, shapes, materials and colours remain, while everything the description below says differently, including where the camera stands, is as described.`,
    );
  else if (at > 1)
    out.push(
      `<Picture 1> shows the ${r.kind} of the target image as it is now. It is partially preserved: everything the description below doesn't change remains exactly as in <Picture 1>.`,
    );
  refs.forEach((x, i) => {
    const tag = `<Picture ${at + i}>`;
    const kind =
      x.asset_id && db.select().from(assets).where(eq(assets.id, x.asset_id)).get()?.kind;
    out.push(`${tag} is a reference picture${x.asset_id ? ` of ${x.name}` : ''}.`);
    if (how.includes(tag)) return;
    if (x.keep) out.push(`The target image takes this from ${tag}: ${x.keep.replace(/\.$/, '')}.`);
    else if (r.kind === 'character' && (!kind || kind === 'character'))
      out.push(
        `${tag} is partially preserved: the shape of the eyes, nose, mouth and ears, the eye colour, the skin tone and the hair colour remain, while the age, body and clothes are the ones described below.`,
      );
    else
      out.push(
        `${tag} is partially preserved: its design, materials and colours remain wherever the description below doesn't say otherwise.`,
      );
  });
  if (how.trim()) out.push(how.trim());
  if (refs.length)
    out.push(
      'The target image is a new picture, not a copy of a reference: its pose, framing and backdrop are the ones described below.',
    );
  return out.join(' ');
}

/**
 * Cuts the front figure out of the picture a redo starts from, when that is a sheet of several.
 * Given the whole sheet, the picture model tends to draw another sheet.
 */
async function cutFront(db: Db, r: Row) {
  const cur = r.editAssetId && r.editFromCurrent && currentVersion(db, r.editAssetId);
  const share = cur && FRONT_SHARE[cur.v.cover];
  if (!cur || !share || cur.v.frontSha256) return;
  // Without one (ffmpeg can't read the picture), the redo starts from it whole.
  const front = await frontFigure(db, cur.v.sha256, share);
  if (front)
    db.update(assetVersions)
      .set({ frontSha256: front })
      .where(
        and(eq(assetVersions.assetId, cur.v.assetId), eq(assetVersions.version, cur.v.version)),
      )
      .run();
}

function makeLooks(
  deps: BuilderDeps,
  id: string,
  prompt: string,
  note: string,
  description?: string,
  how?: string,
) {
  const r = row(deps.db, id);
  const wf = workflowFor(deps.db, r);
  const room = refRoom(deps.db, r) ?? 0;
  if (r.refs.length > room) {
    throw badRequest({
      code: 'NO_REF_ROOM',
      message: `${loadWorkflow(deps.db, wf).name} takes ${room || 'no'} reference picture${room === 1 ? '' : 's'}. Choose the MiniMax H3 Image ${r.kind} workflow in Settings, or remove ${room ? 'some' : 'them'}.`,
    });
  }
  // A workflow with no picture slots makes a redo from the words alone.
  const slots = loadWorkflow(deps.db, wf).mapping.pictures.length;
  const pictures = [...editRef(deps.db, r), ...r.refs.map((x) => refFile(deps.db, x))];
  const words = slots && pictures.length ? `${pictureWords(deps.db, r, r.refs, how)}\n\n` : '';
  const ids = Array.from({ length: OPTIONS }, () =>
    queueImageJob(deps.db, {
      workflowId: wf,
      kind: 'asset_look',
      projectId: r.projectId,
      prompt: words + prompt,
      pictures,
    }),
  );
  const rounds = [
    ...row(deps.db, id).rounds,
    { note, prompt, job_ids: ids, ...(description && { description }) },
  ];
  update(deps.db, id, { rounds });
  holdViews(deps.db, id);
  deps.kick();
  return rounds.length;
}

type ViewSpec = (typeof BUILD_VIEWS)[BuildKind][number];

/** How a views workflow takes its prompt. */
type ViewStyle = {
  /** It edits the accepted picture (a scene_views / prop_views workflow), so it sees the look. */
  edit: boolean;
  /** It loads the Qwen-Image-Edit 2511 Multiple-Angles LoRA, which wants its own camera words. */
  angles: boolean;
  /** It loads MiniMax H3 Image, whose workflow already says what to keep of the place. */
  h3?: boolean;
};

const ANGLES_LORA = /multiple[-_ ]?angles/i;
const H3_IMAGE = /minimax_h3_image/i;

/**
 * The prompt for one view. An edit workflow already sees the accepted picture, so it gets the
 * camera move first and no repeat of the look: restating the look (written for one wide,
 * front-on picture) and "unchanged" made the edit model hand back the same picture four
 * times. A plain picture workflow can't see the look, so it gets the look, then the camera.
 * `shows` is what the chat model wrote for this view of this place; it takes the place of the
 * general words, and nothing after it says "same" again.
 */
export function viewPrompt(
  kind: BuildKind,
  look: string,
  spec: Pick<ViewSpec, 'ask' | 'angle'>,
  style: ViewStyle,
  note = '',
  shows = '',
) {
  const keep =
    kind === 'scene'
      ? 'Same place, same architecture, materials, colours, weather, time of day and light as the reference picture; fill in anything it did not show in the same style.'
      : kind === 'prop'
        ? 'Same object, same shape, materials, colours and markings as the reference picture. Plain background, even light.'
        : 'Same character as the reference picture. Plain background, even light.';
  const extra = note ? ` ${note}` : '';
  if (style.edit) {
    const lora = style.angles && spec.angle ? `<sks> ${spec.angle}\n\n` : '';
    if (shows) return `${lora}New camera position: ${shows}.${extra}`;
    const rules = kind === 'scene' && style.h3 ? '' : ` ${keep}`;
    return `${lora}New camera position: ${spec.ask}. The framing must clearly differ from the reference picture.${rules}${extra}`;
  }
  return `${look}\n\nCamera: ${spec.ask}. ${keep}${extra}`;
}

/**
 * Workflow for one-at-a-time views: the kind's own views workflow (scene_views, prop_views)
 * when one is set, else the kind's picture workflow with the look as its reference.
 */
function viewWorkflowFor(db: Db, r: Row): { id: string; style: ViewStyle } {
  const d = defaultsFor(db, r);
  const views = r.kind === 'scene' ? d.scene_views : r.kind === 'prop' ? d.prop_views : null;
  if (!views) return { id: workflowFor(db, r), style: { edit: false, angles: false } };
  const w = db
    .select({ graph: workflows.graph })
    .from(workflows)
    .where(eq(workflows.id, views))
    .get();
  const files = w ? modelFiles(w.graph as ComfyGraph) : [];
  return {
    id: views,
    style: {
      edit: true,
      angles: files.some((f) => ANGLES_LORA.test(f)),
      h3: files.some((f) => H3_IMAGE.test(f)),
    },
  };
}

/** Does the chat model write this view's words before it is made? */
const isWritten = (r: Row, spec: Partial<ViewSpec>, style: ViewStyle) =>
  r.kind === 'scene' && style.edit && !!spec.written;

/** View jobs on hold with their general words, while the chat model writes better ones. */
function unwritten(db: Db, r: Row): { view: ViewRow; job: JobRow }[] {
  if (!r.look) return [];
  const rows = jobRows(
    db,
    r.views.map((v) => v.job_id),
  );
  return r.views.flatMap((view) => {
    const job = rows.get(view.job_id);
    return job?.status === 'held' && job.prompt ? [{ view, job }] : [];
  });
}

/** Sends a view job that was on hold; one that was cancelled or replaced meanwhile stays gone. */
const release = (db: Db, jobId: string, prompt?: string) =>
  db
    .update(jobs)
    .set({ status: 'queued', ...(prompt && { prompt }) })
    .where(and(eq(jobs.id, jobId), eq(jobs.status, 'held')))
    .run();

/**
 * Has the chat model write what the held views show, from the approved picture, then sends them.
 * If it can't, they go with their general words. Runs in the background: approving stays quick.
 */
async function writeAndSend(deps: BuilderDeps, id: string, only?: string) {
  const { db } = deps;
  const r = row(db, id);
  const todo = unwritten(db, r).filter((x) => !only || x.view.job_id === only);
  if (!todo.length || !r.look) return;
  let words = new Map<string, string>();
  try {
    const { sha256, filename, mime } = outputRef(db, r.look.job_id, 'look');
    words = await writeViews(
      {
        ...{ db, llm: deps.llm, settings: getLlmSettings(db) },
        ...{ projectId: r.projectId, buildId: id },
      },
      {
        name: r.name,
        prompt: r.look.prompt,
        picture: { sha256, name: filename, mime: mime as Attachment['mime'] },
      },
      todo.map(({ view }) => ({ name: view.name, note: view.note ?? '' })),
    );
  } catch {
    // Not set up, no picture input, or no answer: a failed call is already in the problems list.
  }
  const specs = BUILD_VIEWS[r.kind as BuildKind];
  const { style } = viewWorkflowFor(db, r);
  for (const { view, job } of todo) {
    const shows = words.get(view.name);
    const spec = specs.find((s) => s.name.toLowerCase() === view.name.toLowerCase());
    release(
      db,
      job.id,
      shows && spec
        ? viewPrompt(r.kind as BuildKind, r.look.prompt, spec, style, view.note, shows)
        : undefined,
    );
  }
  deps.kick();
}

const sendViews = (deps: BuilderDeps, id: string, only?: string) =>
  void writeAndSend(deps, id, only).catch(() => {
    // The studio closed, or the build was deleted meanwhile.
  });

/** Views whose words were being written when the studio stopped go with their general words. */
export function releaseViews(db: Db) {
  for (const r of db.select().from(assetBuilds).all())
    for (const { job } of unwritten(db, r)) release(db, job.id);
}

type ViewRow = Row['views'][number];

/** A view job that is no longer wanted: a held one goes, an unfinished one is cancelled. */
function retire(db: Db, jobId: string) {
  const j = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
  if (!j) return;
  if (j.status === 'held') db.delete(jobs).where(eq(jobs.id, jobId)).run();
  else finishJob(db, jobId, 'canceled');
}

/** A view job lined up until a look is approved. It never goes to a pod while held. */
const heldJob = (db: Db, r: Row, workflowId: string) =>
  queueImageJob(db, {
    workflowId,
    kind: 'asset_view',
    projectId: r.projectId,
    prompt: '',
    pictures: [],
    status: 'held',
  });

/** One view of a character sheet, as its own job that makes only that output. */
function sheetJob(
  db: Db,
  r: Row,
  workflowId: string,
  output: string,
  prompt: string,
  look: ReturnType<typeof outputRef>,
  note?: string,
) {
  if (!sheetMakes(db, workflowId, output)) {
    throw badRequest({
      code: 'VIEW_NOT_MADE',
      message: `${loadWorkflow(db, workflowId).name} can’t make this view. Choose another character views workflow in Settings, or remove the view.`,
    });
  }
  return queueImageJob(db, {
    workflowId,
    kind: 'asset_view',
    projectId: r.projectId,
    prompt: note ? `${prompt}\n\n${note}` : prompt,
    pictures: [look, ...editRef(db, r)],
    only: [output],
  });
}

/** Has the build any view beyond, besides or missing from the standard set, or a note? */
function viewsChanged(db: Db, r: Row): boolean {
  if (!r.views.length || r.savedAssetId || !r.holdViews) return false;
  if (r.views.some((v) => v.ask || v.note)) return true;
  const want = standardViews(db, r).map((v) => v.name.toLowerCase());
  const have = r.views.map((v) => v.name.toLowerCase());
  return have.length !== want.length || want.some((n) => !have.includes(n));
}

/** The views the character workflow can make. */
function sheetViews(db: Db, r: Row) {
  const sheet = sheetWorkflowFor(db, r);
  return sheet ? SHEET_VIEWS.filter((v) => sheetMakes(db, sheet, v.output)) : [];
}

/** Views to offer in one press: ready-made ones the build doesn't have. */
function moreViews(db: Db, r: Row): string[] {
  if (r.savedAssetId) return [];
  return readyMade(db, r)
    .map((v) => v.name)
    .filter((n) => r.viewName === null || n === FULL_SHEET)
    .filter((n) => !r.views.some((v) => v.name === n));
}

/** Views that need no camera words: the character workflow's own, else the kind's usual ones. */
const readyMade = (db: Db, r: Row): { name: string; output?: string }[] =>
  sheetWorkflowFor(db, r)
    ? sheetViews(db, r)
    : BUILD_VIEWS[r.kind as BuildKind].map(({ name }) => ({ name }));

/**
 * The standard views of a build, with no jobs yet. A character gets only its full sheet, the one
 * picture shots send; a workflow that can't make one gives the sheets it has. Everything else has
 * one per BUILD_VIEWS entry. A picture added to an asset is one picture: a character's as a full
 * sheet when the workflow makes them, anything else's as the look itself.
 */
function standardViews(db: Db, r: Row): ViewRow[] {
  const all = sheetViews(db, r);
  const full = all.filter((v) => v.name === FULL_SHEET);
  if (r.viewName !== null) return full.map((v) => ({ ...v, job_id: '', accepted: false }));
  return sheetWorkflowFor(db, r)
    ? (full.length ? full : all).map((v) => ({ ...v, job_id: '', accepted: false }))
    : BUILD_VIEWS[r.kind as BuildKind].map((v) => ({
        name: v.name,
        job_id: '',
        accepted: false,
      }));
}

/** Gives each view a new held job. */
function holdAll(db: Db, r: Row, views: ViewRow[]): ViewRow[] {
  const made = new Map<string, string>();
  const out = views.map((v) => {
    // Every view is its own job; older builds whose sheet views shared one get split here.
    const key = `view:${v.name}`;
    let job = made.get(key);
    if (!job) {
      const old = v.job_id
        ? db.select({ wf: jobs.workflowId }).from(jobs).where(eq(jobs.id, v.job_id)).get()
        : undefined;
      const wf =
        old?.wf ??
        (v.output ? (sheetWorkflowFor(db, r) ?? workflowFor(db, r)) : viewWorkflowFor(db, r).id);
      job = heldJob(db, r, wf);
      made.set(key, job);
    }
    return { ...v, job_id: job, accepted: false };
  });
  for (const j of new Set(views.map((v) => v.job_id).filter(Boolean))) retire(db, j);
  return out;
}

/**
 * Lines up the build's views on hold while its looks are made, so approving a look sends them
 * straight to the pods. Does nothing once views exist, or when the usual views aren't wanted.
 */
function holdViews(db: Db, id: string) {
  const r = row(db, id);
  if (r.look || r.views.length || !r.holdViews) return;
  addUsualViews(db, id);
}

/** Puts the usual views the build doesn't have on hold beside the ones it has. */
function addUsualViews(db: Db, id: string) {
  const r = row(db, id);
  const missing = standardViews(db, r).filter((v) => !r.views.some((x) => x.name === v.name));
  try {
    update(db, id, { views: inSheetOrder([...holdAll(db, r, missing), ...r.views]) });
  } catch {
    // A views workflow that can't run yet: the views are made, or refused, at approval as before.
  }
}

/**
 * Makes every view from the approved look. Held jobs are replaced by real ones carrying the
 * look, any change asked for, and the workflow chosen now; older unfinished jobs are cancelled.
 */
function startViews(db: Db, r: Row, look: ReturnType<typeof outputRef>, prompt: string): ViewRow[] {
  const kind = r.kind as BuildKind;
  const sheet = sheetWorkflowFor(db, r);
  // A view lined up for a workflow that made it is dropped when the one chosen now can't.
  const kept = r.views.filter((v) => !v.output || !sheet || sheetMakes(db, sheet, v.output));
  const views =
    !r.holdViews || kept.some((v) => !v.ask) ? kept : [...standardViews(db, r), ...kept];
  const specs = BUILD_VIEWS[kind];
  const standard = views.filter((v) => !v.ask && !v.output);
  let wf: ReturnType<typeof viewWorkflowFor> | undefined;
  const out = views.map((v) => {
    if (v.output) {
      // Each sheet view is its own job: the workflow makes only that output.
      if (!sheet) {
        throw badRequest({
          code: 'NO_WORKFLOW',
          message: 'Choose a default character views workflow in Settings first.',
        });
      }
      const job = sheetJob(db, r, sheet, v.output, prompt, look, v.note);
      return { ...v, job_id: job, accepted: false };
    }
    // Builds made before a view was renamed keep their old names: match those by position.
    const spec = v.ask
      ? { ask: v.ask }
      : (specs.find((x) => x.name.toLowerCase() === v.name.toLowerCase()) ??
        specs[standard.indexOf(v)]);
    if (!spec) throw notFound('View');
    wf ??= viewWorkflowFor(db, r);
    const job = queueImageJob(db, {
      workflowId: wf.id,
      kind: 'asset_view',
      projectId: r.projectId,
      prompt: viewPrompt(kind, prompt, spec, wf.style, v.note ?? ''),
      pictures: [look],
      ...(isWritten(r, spec, wf.style) && { status: 'held' }),
    });
    return { ...v, job_id: job, accepted: false };
  });
  for (const id of new Set(r.views.map((v) => v.job_id).filter(Boolean))) retire(db, id);
  return out;
}

/** Picks a look and starts the views H3 needs to keep it the same in every shot. */
export function acceptLook(deps: BuilderDeps, id: string, jobId: string) {
  const r = row(deps.db, id);
  const round = r.rounds.find((x) => x.job_ids.includes(jobId));
  if (!round) throw notFound('Option');
  const look = outputRef(deps.db, jobId, 'look');
  const held = r.views.some(
    (v) =>
      deps.db.select({ s: jobs.status }).from(jobs).where(eq(jobs.id, v.job_id)).get()?.s ===
      'held',
  );
  const views = deps.db.transaction((tx) => startViews(tx as unknown as Db, r, look, round.prompt));
  update(deps.db, id, {
    look: {
      job_id: jobId,
      prompt: round.prompt,
      ...(round.description && { description: round.description }),
    },
    views,
    log: [
      ...r.log,
      { you: true, text: `Accept option ${round.job_ids.indexOf(jobId) + 1}` },
      {
        you: false,
        text: !views.length
          ? 'Good. You can save it now. If you want a view of it, such as another angle, add it first.'
          : held
            ? 'Good. The views that were on hold are on their way to the pods now. Accept each one, or tell me what’s off.'
            : 'Good. I’m making the views H3 needs to keep it the same in every shot. Accept each one, or tell me what’s off.',
      },
    ],
  });
  sendViews(deps, id);
  deps.kick();
  return getBuild(deps.db, id);
}

/** Goes back to choosing a look. Views go back on hold (with their notes) for the next one. */
export function dropLook(db: Db, id: string) {
  const r = row(db, id);
  let views: ViewRow[] = [];
  if (r.holdViews || r.views.length) {
    try {
      views = holdAll(db, r, r.views.length ? r.views : standardViews(db, r));
    } catch {
      views = [];
    }
  }
  if (!views.length) for (const v of new Set(r.views.map((x) => x.job_id))) retire(db, v);
  update(db, id, { look: null, views });
  return getBuild(db, id);
}

export function remakeView(deps: BuilderDeps, id: string, name: string, note: string) {
  const r = row(deps.db, id);
  const view = r.views.find((v) => v.name.toLowerCase() === name.toLowerCase());
  if (!r.look) {
    // Before a look is approved: keep the change for when the view is made.
    if (!view) {
      throw conflict({
        code: 'NO_LOOK',
        message: r.views.length
          ? `There is no ${name} view. The views are ${r.views.map((v) => v.name).join(', ')}.`
          : 'Accept a look first.',
      });
    }
    const together = r.views.filter((v) => v.job_id === view.job_id);
    let views = r.views.map((v) => (together.includes(v) ? { ...v, note } : v));
    const j = deps.db.select({ s: jobs.status }).from(jobs).where(eq(jobs.id, view.job_id)).get();
    if (j?.s !== 'held') {
      const again = holdAll(
        deps.db,
        r,
        views.filter((v) => v.job_id === view.job_id),
      );
      views = views.map((v) => again.find((x) => x.name === v.name) ?? v);
    }
    update(deps.db, id, { views });
    return getBuild(deps.db, id);
  }
  const look = outputRef(deps.db, r.look.job_id, 'look');
  if (view?.output) {
    // One sheet view, on its own: the other views keep their pictures.
    const sheet = sheetWorkflowFor(deps.db, r);
    if (!sheet) {
      throw badRequest({
        code: 'NO_WORKFLOW',
        message: 'Choose a default character views workflow in Settings first.',
      });
    }
    const job = sheetJob(deps.db, r, sheet, view.output, r.look.prompt, look, note);
    if (!r.views.some((v) => v !== view && v.job_id === view.job_id)) retire(deps.db, view.job_id);
    update(deps.db, id, {
      views: r.views.map((v) => (v === view ? { ...v, job_id: job, accepted: false, note } : v)),
    });
    deps.kick();
    return getBuild(deps.db, id);
  }
  if (!view) throw notFound('View');
  const specs = BUILD_VIEWS[r.kind as BuildKind];
  const standard = r.views.filter((v) => !v.ask && !v.output);
  // Builds made before a view was renamed keep their old names: match those by position.
  const spec = view.ask
    ? { ask: view.ask }
    : (specs.find((v) => v.name.toLowerCase() === name.toLowerCase()) ??
      specs[standard.indexOf(view)]);
  if (!spec) throw notFound('View');
  const wf = viewWorkflowFor(deps.db, r);
  const job = queueImageJob(deps.db, {
    workflowId: wf.id,
    kind: 'asset_view',
    projectId: r.projectId,
    prompt: viewPrompt(r.kind as BuildKind, r.look.prompt, spec, wf.style, note),
    pictures: [look],
    ...(isWritten(r, spec, wf.style) && { status: 'held' }),
  });
  // One still on hold for its words is replaced by this one.
  if (unwritten(deps.db, r).some((x) => x.view === view)) retire(deps.db, view.job_id);
  update(deps.db, id, {
    views: r.views.map((v) => (v === view ? { ...v, job_id: job, accepted: false, note } : v)),
  });
  sendViews(deps, id, job);
  deps.kick();
  return getBuild(deps.db, id);
}

/**
 * Adds a view: a ready-made one by its name, or any other with its camera words. Made now when a
 * look is approved, else held until one is.
 */
export function addView(
  deps: BuilderDeps,
  id: string,
  b: { name: string; ask?: string; note?: string },
) {
  const r0 = row(deps.db, id);
  if (r0.savedAssetId)
    throw conflict({
      code: 'BUILD_SAVED',
      message: 'This build is saved. Redo the asset to change it.',
    });
  const name = b.name.trim();
  if (r0.viewName !== null && name.toLowerCase() !== FULL_SHEET.toLowerCase())
    throw conflict({
      code: 'ONE_PICTURE',
      message: 'This build adds one picture. Start another from the Library for the next one.',
    });
  if (r0.views.some((v) => v.name.toLowerCase() === name.toLowerCase()))
    throw conflict({ code: 'VIEW_EXISTS', message: `There is already a ${name} view.` });
  if (!r0.look && !r0.views.length && r0.holdViews) {
    // Line up the usual views too, so approving a look makes all of them.
    try {
      update(deps.db, id, { views: holdAll(deps.db, r0, standardViews(deps.db, r0)) });
    } catch {
      // Made at approval instead.
    }
  }
  const r = row(deps.db, id);
  const note = b.note ?? '';
  const known = sheetViews(deps.db, r).find((v) => v.name.toLowerCase() === name.toLowerCase());
  if (known) {
    // One the character workflow makes itself.
    if (!r.views.some((v) => v.name === known.name)) {
      const wf = sheetWorkflowFor(deps.db, r)!;
      const job_id = r.look
        ? sheetJob(
            deps.db,
            r,
            wf,
            known.output,
            r.look.prompt,
            outputRef(deps.db, r.look.job_id, 'look'),
            note,
          )
        : heldJob(deps.db, r, wf);
      update(deps.db, id, {
        views: inSheetOrder([
          ...r.views,
          { ...known, job_id, accepted: false, ...(note && { note }) },
        ]),
      });
      deps.kick();
    }
    return getBuild(deps.db, id);
  }
  const ask = b.ask?.trim();
  const usual = readyMade(deps.db, r).find((v) => v.name.toLowerCase() === name.toLowerCase());
  if (usual && !ask) {
    // One of the kind's usual views: the studio has its camera words.
    if (r.views.some((v) => v.name === usual.name)) return getBuild(deps.db, id);
    const job_id = r.look ? '' : heldJob(deps.db, r, viewWorkflowFor(deps.db, r).id);
    update(deps.db, id, {
      views: [...r.views, { name: usual.name, job_id, accepted: false, ...(note && { note }) }],
    });
    return r.look ? remakeView(deps, id, usual.name, note) : getBuild(deps.db, id);
  }
  if (!ask)
    throw badRequest({ code: 'NO_ASK', message: 'Say what the camera shows in this view.' });
  const wf = viewWorkflowFor(deps.db, r);
  const job = r.look
    ? queueImageJob(deps.db, {
        workflowId: wf.id,
        kind: 'asset_view',
        projectId: r.projectId,
        prompt: viewPrompt(r.kind as BuildKind, r.look.prompt, { ask }, wf.style, note),
        pictures: [outputRef(deps.db, r.look.job_id, 'look')],
      })
    : heldJob(deps.db, r, wf.id);
  update(deps.db, id, {
    views: [...r.views, { name, job_id: job, accepted: false, ask, ...(note && { note }) }],
  });
  deps.kick();
  return getBuild(deps.db, id);
}

const notSaved = (r: Row) => {
  if (r.savedAssetId)
    throw conflict({
      code: 'BUILD_SAVED',
      message: 'This build is saved. Redo the asset to change it.',
    });
};

/** Takes one view out of the build; the asset is saved without it. */
export function removeView(db: Db, id: string, name: string) {
  const r = row(db, id);
  notSaved(r);
  const v = r.views.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!v) throw notFound('View');
  // Any view can go, standard ones too; "Reset to the standard views" brings them back.
  if (v.job_id && !r.views.some((x) => x !== v && x.job_id === v.job_id)) retire(db, v.job_id);
  update(db, id, { views: r.views.filter((x) => x !== v) });
  return getBuild(db, id);
}

/**
 * Back to what the build makes by itself: extra views go, notes are cleared and unfinished view
 * jobs are cancelled. With "Also make the usual views" on, those are made again from the approved
 * look, or wait on hold for the next one.
 */
export function resetViews(deps: BuilderDeps, id: string) {
  const { db } = deps;
  const r = row(db, id);
  notSaved(r);
  for (const j of new Set(r.views.map((v) => v.job_id).filter(Boolean))) retire(db, j);
  const fresh = { ...r, views: [] };
  let views: ViewRow[] = [];
  if (r.look) {
    const look = outputRef(db, r.look.job_id, 'look');
    const prompt = r.look.prompt;
    views = db.transaction((tx) => startViews(tx as unknown as Db, fresh, look, prompt));
  } else if (r.holdViews) {
    try {
      views = holdAll(db, fresh, standardViews(db, fresh));
    } catch {
      views = [];
    }
  }
  update(db, id, { views });
  sendViews(deps, id);
  deps.kick();
  return getBuild(db, id);
}

export function acceptViews(db: Db, id: string, names: string[] | 'all') {
  const r = row(db, id);
  const dto = buildDto(db, r);
  const ready = new Set(dto.views.filter((v) => v.status === 'ready').map((v) => v.name));
  update(db, id, {
    views: r.views.map((v) =>
      (names === 'all' || names.includes(v.name)) && ready.has(v.name)
        ? { ...v, accepted: true }
        : v,
    ),
  });
  return getBuild(db, id);
}

/**
 * Saves the look and its accepted views to the library: a new asset, or a new version of the one
 * edited. Views that aren't accepted are left out, and their unfinished jobs are cancelled.
 * `coverView` puts a view on the cover instead, when it was corrected after the look was accepted.
 */
export function saveBuild(db: Db, id: string, addToProject: boolean, coverView?: string) {
  let r = row(db, id);
  const dto = buildDto(db, r);
  const adds = r.viewName !== null;
  const missing = [
    !dto.look && 'accept a look',
    !(adds ? r.viewName : r.name)!.trim() && 'give it a name',
  ].filter(Boolean);
  if (missing.length) {
    throw conflict({ code: 'BUILD_NOT_READY', message: `First ${missing.join(', ')}.` });
  }
  if (coverView && !r.views.some((v) => v.name === coverView)) throw notFound('View');
  // A view picked for the cover counts as accepted.
  const kept = r.views.filter((v) => v.accepted || v.name === coverView);
  if (kept.length < r.views.length) {
    const jobsKept = new Set(kept.map((v) => v.job_id));
    for (const j of new Set(r.views.map((v) => v.job_id))) if (!jobsKept.has(j)) retire(db, j);
    update(db, id, { views: kept });
    r = row(db, id);
  }
  const look = outputRef(db, r.look!.job_id, r.name.trim());
  const pictures = r.views.map((v) => ({
    name: v.name,
    ...outputRef(db, v.job_id, v.name, v.output),
  }));
  if (adds) {
    if (!r.editAssetId)
      throw conflict({
        code: 'ASSET_GONE',
        message: `${r.name} is not in the library any more, so the picture can’t be added to it.`,
      });
    const sheet = pictures.find((v) => v.name === FULL_SHEET);
    const words = r.exactWords.trim();
    const asset = addPicture(db, r.editAssetId, r.kind, {
      name: r.viewName!.trim(),
      sha256: (sheet ?? look).sha256,
      ...(sheet && { sheet: true }),
      ...(words && words !== getAsset(db, r.editAssetId).exact_words.trim() && { words }),
      added: true,
    });
    update(db, id, { savedAssetId: asset.id });
    return { build: getBuild(db, id), asset };
  }
  const chosen = pictures.find((v) => v.name === coverView);
  const main = chosen ?? look;
  const blob = db.select().from(blobs).where(eq(blobs.sha256, main.sha256)).get()!;
  const file = { sha256: main.sha256, filename: look.filename, mime: main.mime, bytes: blob.bytes };
  const parts: { cover: string; exactWords: string; views: AssetPicture[] } = {
    cover: chosen?.name ?? '',
    exactWords: r.exactWords,
    views: [
      ...(chosen ? [{ name: LOOK_NAME, sha256: look.sha256 }] : []),
      ...pictures.filter((v) => v !== chosen).map(({ name, sha256 }) => ({ name, sha256 })),
    ],
  };
  let assetId: string;
  let version: number;
  if (r.editAssetId) {
    const names = [parts.cover, ...parts.views.map((v) => v.name)].map((n) => n.toLowerCase());
    parts.views.push(
      ...addedViews(db, r.editAssetId).filter((v) => !names.includes(v.name.toLowerCase())),
    );
    const res = addVersion(db, r.editAssetId, r.kind, file, parts);
    assetId = res.asset.id;
    version = res.asset.current_version;
  } else {
    const res = importAsset(db, {
      kind: r.kind as BuildKind,
      name: r.name.trim(),
      notes: '',
      projectId: addToProject && r.projectId ? r.projectId : undefined,
      file,
    });
    assetId = res.asset.id;
    version = res.asset.current_version;
  }
  db.update(assetVersions)
    .set(parts)
    .where(and(eq(assetVersions.assetId, assetId), eq(assetVersions.version, version)))
    .run();
  patchAsset(db, assetId, r.kind, {
    name: r.name.trim(),
    ...(r.look?.description && { notes: r.look.description }),
  });
  if (addToProject && r.projectId && r.editAssetId) {
    db.insert(projectAssets)
      .values({ projectId: r.projectId, assetId, version })
      .onConflictDoNothing()
      .run();
    bringVoices(db, [assetId]);
  }
  update(db, id, { savedAssetId: assetId });
  return { build: getBuild(db, id), asset: getAsset(db, assetId) };
}

// ---------- The builder chat ----------

const field = (about: string) => z.string().max(600).optional().describe(about);
/** What a character looks like, field by field; saved with the asset as its description. */
const CharacterDescription = z.object({
  identity: field(
    'Who they are at a glance: age, build of person, role in the story. A creature: what kind of being it is',
  ),
  face: field(
    'Face shape, skin, eyes, distinctive marks, usual expression. A creature: head shape, jaws, teeth, eyes',
  ),
  body: field(
    'Height, build, posture. A creature: body plan (legs, stance, proportions, tail) and size against an adult person',
  ),
  hair: field(
    'Colour, length, style, including how it looks from behind. A creature: what covers it (plates, hide, scales, fur)',
  ),
  outfit: field('Every garment with colour, material and fit, layer by layer'),
  footwear: field('Shoes or boots, or barefoot'),
  headwear: field('Hat or other headwear, or none'),
  style: field('Medium: live-action photograph, animated, painterly, and so on'),
});
type CharacterDescription = z.infer<typeof CharacterDescription>;

const LABELS: Record<keyof CharacterDescription, string> = {
  identity: 'Identity',
  face: 'Face',
  body: 'Body',
  hair: 'Hair',
  outfit: 'Outfit',
  footwear: 'Footwear',
  headwear: 'Headwear',
  style: 'Style',
};

/** The description as plain lines, in a fixed order, leaving out empty fields. */
export function describeCharacter(d: CharacterDescription): string {
  return (Object.keys(LABELS) as (keyof CharacterDescription)[])
    .map((k) => (d[k]?.trim() ? `${LABELS[k]}: ${d[k]!.trim()}` : ''))
    .filter(Boolean)
    .join('\n');
}

const MakeLooks = z.object({
  prompt: z.string().min(1).max(6000).describe('The picture prompt for the image workflow'),
  note: z.string().max(200).describe('A few words on what this round tries, for the filmmaker'),
  description: CharacterDescription.optional().describe(
    'Characters only: the look field by field. The prompt must agree with it.',
  ),
  references: z
    .string()
    .max(2000)
    .optional()
    .describe(
      'Only with reference pictures: what the new picture takes from each and what it changes, naming each by its <Picture N> tag',
    ),
  words: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .describe(
      'The exact words every shot prompt will repeat for this asset: short, visual, specific. Saved at once when it has none yet; to change words it has, call set_words.',
    ),
});
/** `words` is asked for every time, but a round without it is still made. */
const looksSchema = () => {
  const s = toolSchema(MakeLooks) as ToolParam['input_schema'] & { required?: string[] };
  return { ...s, required: [...(s.required ?? []), 'words'] };
};
const UseReference = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .describe('The library asset’s name, or the file name of a picture attached to this chat'),
  keep: z
    .string()
    .trim()
    .max(500)
    .default('')
    .describe('What to use from it, e.g. "the same person, aged 8"'),
});
const SetWords = z.object({ words: z.string().min(1).max(2000) });
const RemakeView = z.object({ view: z.string(), note: z.string().max(1000) });
const AddView = z.object({
  name: z.string().trim().min(1).max(60).describe('Short name, e.g. "Hood down" or "Hands"'),
  ask: z
    .string()
    .trim()
    .max(1000)
    .default('')
    .describe(
      'What the camera shows, e.g. "a close-up of the face, three-quarter angle". Leave it out for a ready-made name.',
    ),
  note: z.string().max(1000).default(''),
});

const TOOLS: ToolParam[] = [
  {
    name: 'make_looks',
    description: `Makes ${OPTIONS} picture options on the pods from one prompt. They show to the filmmaker together; they pick one or ask for changes.`,
    input_schema: looksSchema(),
  },
  {
    name: 'use_reference',
    description: `Gives the picture model a picture to work from, besides the words: a library asset, or a picture the filmmaker attached here. Use it when the new asset must match something that already exists. Up to ${MAX_BUILD_REFS}. Call it before make_looks, and wait for its answer: it shows you the picture and gives its tag.`,
    input_schema: toolSchema(UseReference),
  },
  {
    name: 'set_words',
    description:
      'Sets the exact words every shot prompt will repeat for this asset. Short, visual, specific. The filmmaker can edit them.',
    input_schema: toolSchema(SetWords),
  },
  {
    name: 'remake_view',
    description:
      'Makes one view of the accepted look again, with a change. Before a look is accepted, the change is kept and used when the view is made.',
    input_schema: toolSchema(RemakeView),
  },
  {
    name: 'add_view',
    description:
      'Adds a reference view. No views are made unless the filmmaker asks for one, so add one only then. Ready-made names that need no camera words: for a person or creature Full sheet, Turnaround, Bust and Face, for a place Reverse angle, From the left, From above and Close detail, for a prop Front, Back, "In a hand, for size" and Close detail. Before a look is accepted it waits on hold and is made with the others once the filmmaker accepts one.',
    input_schema: toolSchema(AddView),
  },
];

/** The picture a name stands for: one attached to the chat, else the library's. */
function findRef(db: Db, r: Row, name: string): Omit<BuildRef, 'keep'> {
  const want = name.toLowerCase();
  const file = r.log
    .flatMap((m) => m.attachments ?? [])
    .findLast((a) => a.mime.startsWith('image/') && a.name.toLowerCase() === want);
  if (file) return { sha256: file.sha256, name: file.name, asset_id: null, picture: '' };
  const inProject = r.projectId && assetNamed(projectAssetList(db, r.projectId), name);
  const library = listAssets(db, {}).filter((a) => a.latest.mime.startsWith('image/'));
  const a =
    library.find((x) => inProject && x.id === inProject.asset_id) ??
    library.find((x) => x.name.trim().toLowerCase() === want);
  if (!a) {
    const names = library.slice(0, 60).map((x) => x.name);
    throw badRequest({
      code: 'NO_PICTURE',
      message: `No attached picture or library asset is called ${name}. The library has: ${names.join(', ') || 'nothing yet'}.`,
    });
  }
  return { sha256: a.latest.sha256, name: a.name, asset_id: a.id, picture: a.latest.cover };
}

async function useReference(db: Db, id: string, input: unknown): Promise<ToolAnswer> {
  const i = UseReference.parse(input);
  const r = row(db, id);
  const found = findRef(db, r, i.name);
  const had = r.refs.find((x) => x.sha256 === found.sha256);
  if (!had && r.refs.length >= MAX_BUILD_REFS)
    throw badRequest({
      code: 'REFS_FULL',
      message: `There are already ${MAX_BUILD_REFS} reference pictures. The filmmaker can remove one.`,
    });
  setRefs(
    db,
    id,
    had
      ? r.refs.map((x) => (x === had ? { ...x, keep: i.keep || x.keep } : x))
      : [...r.refs, { ...found, keep: i.keep }],
  );
  await cutRefs(db, id);
  const now = row(db, id);
  const n = now.refs.findIndex((x) => x.sha256 === found.sha256);
  const ref = now.refs[n]!;
  update(db, id, { refs: now.refs.with(n, { ...ref, told: true }) });
  return {
    text: `Added. ${ref.name} is <Picture ${firstRef(db, now) + n}> for the picture model${ref.told ? '' : ', shown below'}.`,
    show: ref.told ? [] : [refShown(db, ref)],
  };
}

/** Runs one tool call and says what came of it, for the model. */
function runTool(
  deps: BuilderDeps,
  id: string,
  tool: string,
  input: unknown,
): ToolAnswer | Promise<ToolAnswer> {
  const { db } = deps;
  if (tool === 'use_reference') return useReference(db, id, input);
  if (tool === 'make_looks') {
    const i = MakeLooks.parse(input);
    // The prompt is also used for the views, where <Picture 1> is the accepted look.
    if (/<Picture \d+>/.test(i.prompt))
      throw new Error(
        'Keep the <Picture N> tags out of "prompt": describe the whole look there in words, and put what to take from each reference in "references".',
      );
    const desc = i.description ? describeCharacter(i.description) : '';
    const n = makeLooks(deps, id, i.prompt, i.note, desc || undefined, i.references);
    const cur = row(db, id);
    update(db, id, {
      log: [...cur.log, { you: false, text: '', round: n - 1 }],
      ...(i.words && !cur.exactWords.trim() && { exactWords: i.words }),
    });
    return `Round ${n}: ${OPTIONS} options are being made. The filmmaker sees them when they're done.`;
  }
  if (tool === 'set_words') {
    update(db, id, { exactWords: SetWords.parse(input).words });
    return 'Set. The filmmaker can edit them.';
  }
  const lookNow = !!row(db, id).look;
  if (tool === 'remake_view') {
    const i = RemakeView.parse(input);
    remakeView(deps, id, i.view, i.note);
    return lookNow
      ? `Making the ${i.view} view again.`
      : `Noted for the ${i.view} view; it is made once a look is accepted.`;
  }
  if (tool === 'add_view') {
    const i = AddView.parse(input);
    addView(deps, id, i);
    return lookNow
      ? `Making the ${i.name} view.`
      : `Added ${i.name}; it waits on hold and is made once a look is accepted.`;
  }
  throw new Error(`There is no tool ${tool}.`);
}

/** Tells the chat's model that it adds one picture to a finished asset, and what that one has. */
function addsState(r: Row): string {
  if (r.viewName === null) return '';
  return `\n[This build adds one more picture, "${r.viewName}", to ${r.name}, which is finished and stays as it is. The picture model gets ${r.name}'s current picture as <Picture 1>${r.messages.length ? '' : ', shown here'}. Its exact words are: ${r.exactWords || '(none yet)'}. Make the same ${r.kind}, with only what the filmmaker asks for changed: "prompt" describes the whole of it as it should look now, with nothing left in it that the change removes. If the change makes the exact words wrong, call set_words with words for this picture alone. If the filmmaker said enough, call make_looks now.]`;
}

/** One message from the filmmaker; the builder may make pictures or set the words. */
export async function builderMessage(
  deps: BuilderDeps,
  id: string,
  text: string,
  attachments: Attachment[] = [],
) {
  const { db } = deps;
  const r0 = row(db, id);
  if (busy.has(id))
    throw conflict({ code: 'BUILD_BUSY', message: 'Still answering the last message.' });
  busy.add(id);
  try {
    await cutFront(db, r0);
    await cutRefs(db, id);
    const refs = row(db, id).refs;
    const kind = r0.kind as BuildKind;
    const views = buildDto(db, r0).views.map(
      (v) => `${v.name} ${v.accepted ? 'accepted' : v.status === 'held' ? 'on hold' : v.status}`,
    );
    const state = r0.look
      ? `\n[Look accepted. Views: ${views.join(', ')}]`
      : r0.rounds.length
        ? `\n[${r0.rounds.length} rounds of options made so far${views.length ? `. Views on hold until a look is accepted: ${views.map((v) => v.replace(/ on hold$/, '')).join(', ')}` : ''}]`
        : '';
    const messages = withUserMessage(
      r0.messages as MessageParam[],
      text +
        state +
        (r0.look ? '' : addsState(r0) + refsState(db, row(db, id)) + loraState(db, r0)),
      [
        ...attachments,
        ...(r0.messages.length ? [] : currentShown(db, r0)),
        ...refs.filter((x) => !x.told).map((x) => refShown(db, x)),
      ],
    );
    const shown = attachments.map((a) => ({ ...a, url: `/api/files/${a.sha256}` }));
    update(db, id, {
      messages,
      refs: refs.map((x) => ({ ...x, told: true })),
      log: [...r0.log, { you: true, text, ...(shown.length && { attachments: shown }) }],
    });

    const sys = systemPrompt(db, PURPOSE[kind], {
      projectId: r0.projectId ?? undefined,
      extra: { 'asset.name': r0.name || '(not named yet)', 'asset.description': text },
    });
    await toolChat(
      {
        db,
        llm: deps.llm,
        settings: getLlmSettings(db),
        purpose: PURPOSE[kind],
        promptVersion: sys.version,
        projectId: r0.projectId,
        buildId: id,
      },
      {
        system: sys.text,
        tools: TOOLS,
        messages,
        maxSteps: MAX_STEPS,
        save: (messages, reply) =>
          update(db, id, {
            messages,
            ...(reply && { log: [...row(db, id).log, { you: false, text: reply }] }),
          }),
        run: (tool, input) => runTool(deps, id, tool, input),
      },
    );
  } finally {
    busy.delete(id);
  }
  return getBuild(db, id);
}
