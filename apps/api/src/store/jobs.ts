import { randomInt } from 'node:crypto';
import { and, count, desc, eq, inArray, isNull, lt, ne, notInArray } from 'drizzle-orm';
import {
  ACTIVE_JOB_STATUSES,
  JOB_GROUP_STATUSES,
  ON_POD_STATUSES,
  SIZE_PRESETS,
  fitsH3,
  type JobGroup,
  type JobType,
  type QueueCounts,
  type FrameShape,
  type Job,
  type JobStatus,
  type ProblemKind,
  type Preflight,
  type PreflightProblem,
  type RedoBody,
  type Shot,
  type ShotStatus,
  type TakeReason,
  type RedoPartBody,
  RedoBody as RedoSchema,
  type SubmitShotBody,
  type TestWorkflowBody,
  type MakeMusicBody,
  MakeMusicBody as MakeMusicSchema,
  purposeKind,
  isShotPurpose,
  SubmitShotBody as SubmitSchema,
  TestWorkflowBody as TestSchema,
  joinPromptSections,
  FILM_FPS,
  JOIN_FRAMES,
  MAX_FRAMES,
  lackedVoice,
  voiceWarning,
  nameList,
  flashSize,
  upscaleSize,
  UpscaleBody as UpscaleSchema,
  type UpscaleBody,
  usualSize,
} from '@studio/shared';
import { applyMapping, checkMapping, frameCount, type RunInputs } from '../comfy/mapping.js';
import type { ComfyGraph } from '../comfy/graph.js';
import { canHold, h3Sampler, h3Vaes } from '../comfy/joins.js';
import { canDraft, isFast, isFewSteps } from '../comfy/speed.js';
import { canUpscale } from '../comfy/upscale.js';
import { recordRepairs } from './issues.js';
import { getSystemSettings, recordProblem } from './system.js';
import type { Db } from '../db/index.js';
import {
  blobs,
  jobs,
  pods,
  projects,
  proposals,
  shotRefs,
  shots,
  takeLog,
  workflows,
} from '../db/schema.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { guideFor, guidePrompt, guidePromptStale } from './blockouts.js';
import { boardFor, boardPrompt } from './storyboards.js';
import { shotCodes } from './codes.js';
import {
  buildRefs,
  jobLabel,
  jobType,
  shotTitles,
  typeCondition,
  waitingReasons,
} from './jobmeta.js';
import {
  heldTake,
  heldTakes,
  jobJoins,
  joinArrived,
  joinedRun,
  joinedSides,
  unpromptedJoins,
} from './joins.js';
import { fileUrl, importAsset } from './library.js';
import { castWithoutPicture } from './cast.js';
import { lackingVoice } from './voices.js';
import { cardsChanged, getShot, promptRepairs } from './shots.js';
import { checkShotPrompt } from './promptguide.js';
import { cardClothes, lookProblems } from './looks.js';
import { panelFile, pickOutput } from './pictures.js';
import {
  globalDefaults,
  loadWorkflow,
  projectDefaults,
  shotWorkflowId,
  type LoadedWorkflow,
} from './workflows.js';

export type JobRow = typeof jobs.$inferSelect;
type FileRef = { sha256: string; filename: string; mime: string };

/** The shot a job is for: the one it renders, whose take it upscales, or whose storyboard it draws. */
const shotOf = (r: JobRow) => r.shotId ?? r.inputs.upscale?.shot_id ?? r.inputs.panel?.shot_id;

/** The newest upscale of each of these takes that wasn't canceled, by the take's id. */
function upscalesOf(db: Db, takeIds: string[]): Map<string, [JobRow, Job]> {
  const rows = takeIds.length
    ? db
        .select()
        .from(jobs)
        .where(and(inArray(jobs.upscaleOf, takeIds), ne(jobs.status, 'canceled')))
        .orderBy(jobs.createdAt)
        .all()
    : [];
  const dtos = jobDtos(db, rows);
  return new Map(rows.map((r, i) => [r.upscaleOf!, [r, dtos[i]!]]));
}

function upscaleDto(up: [JobRow, Job] | undefined): Job['upscaled'] {
  if (!up) return null;
  const [made, j] = up;
  const { status, width, height, error, waiting_reason, cost } = j;
  const method = made.inputs.upscale?.flash?.method ?? 'h3';
  const url = j.outputs.find((o) => o.mime.startsWith('video/'))?.url ?? null;
  return { job_id: j.id, method, status, width, height, url, error, waiting_reason, cost };
}

export function jobDtos(db: Db, rows: JobRow[]): Job[] {
  if (rows.length === 0) return [];
  const wf = db
    .select({ id: workflows.id, name: workflows.name, version: workflows.version })
    .from(workflows)
    .where(inArray(workflows.id, [...new Set(rows.map((r) => r.workflowId))]))
    .all();
  const podIds = [...new Set(rows.map((r) => r.podId).filter((x): x is string => !!x))];
  const podRows = podIds.length ? db.select().from(pods).where(inArray(pods.id, podIds)).all() : [];
  const codes = shotCodes(db, [
    ...new Set(rows.map((r) => r.projectId).filter((x): x is string => !!x)),
  ]);
  const titles = shotTitles(db, [
    ...new Set(rows.map((r) => shotOf(r)).filter((x): x is string => !!x)),
  ]);
  const refs = rows.some((r) => r.kind === 'asset_look' || r.kind === 'asset_view')
    ? buildRefs(db)
    : new Map();
  const reasons = waitingReasons(db, rows, refs);
  const bigger = upscalesOf(
    db,
    rows.filter((r) => r.kind === 'shot_video' && r.status === 'succeeded').map((r) => r.id),
  );
  return rows.map((r) => {
    const w = wf.find((x) => x.id === r.workflowId);
    const p = podRows.find((x) => x.id === r.podId);
    const gpu_seconds =
      r.startedAt && r.finishedAt
        ? Math.max(0, (Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000)
        : null;
    return {
      id: r.id,
      kind: r.kind as Job['kind'],
      project_id: r.projectId ?? null,
      shot_id: r.shotId ?? r.inputs.upscale?.shot_id ?? null,
      shot_code: codes.get(r.shotId ?? r.inputs.upscale?.shot_id ?? '') ?? null,
      workflow_id: r.workflowId,
      workflow_name: w?.name ?? '',
      workflow_version: w?.version ?? 0,
      pod_id: r.podId ?? null,
      pod_name: p?.name ?? null,
      status: r.status as JobStatus,
      seed: r.seed,
      width: r.width,
      height: r.height,
      frames: r.frames ?? null,
      prompt: r.prompt,
      error: r.error ?? null,
      outputs: r.outputs.map((o) => ({ ...o, name: o.name ?? null, url: fileUrl(o.sha256) })),
      note: r.note,
      gpu_seconds,
      cost:
        gpu_seconds !== null && p?.hourlyRate != null
          ? Math.round((gpu_seconds / 3600) * p.hourlyRate * 10000) / 10000
          : null,
      created_at: r.createdAt,
      started_at: r.startedAt ?? null,
      render_started_at: r.renderStartedAt ?? null,
      finished_at: r.finishedAt ?? null,
      attempts: r.attempts,
      models_switched: r.modelsSwitched,
      pinned_pod_id: r.pinnedPodId ?? null,
      batch_id: r.batchId ?? null,
      ...(r.status === 'held' && r.inputs.hold?.manual && { held_by_hand: true }),
      label: jobLabel(r, {
        ref: refs.get(r.id),
        code: codes.get(shotOf(r) ?? '') ?? null,
        title: titles.get(shotOf(r) ?? ''),
        workflow: w?.name,
      }),
      type: jobType(r, refs.get(r.id)),
      build_id: refs.get(r.id)?.buildId ?? null,
      waiting_reason: reasons.get(r.id) ?? null,
      clip_check: r.clipCheck ?? null,
      has_data: !!r.takeData,
      joins: jobJoins(r),
      fast: r.sentGraph ? isFast(r.sentGraph) : null,
      part: r.inputs.part
        ? { job_id: r.inputs.part.job_id, first: r.inputs.part.first, last: r.inputs.part.last }
        : null,
      draft: !!r.inputs.draft,
      upscaled: upscaleDto(bigger.get(r.id)),
    };
  });
}

export function jobRow(db: Db, id: string): JobRow {
  const r = db.select().from(jobs).where(eq(jobs.id, id)).get();
  if (!r) throw notFound('Job');
  return r;
}

export const getJob = (db: Db, id: string) => jobDtos(db, [jobRow(db, id)])[0]!;

export function listJobs(
  db: Db,
  q: {
    project_id?: string;
    shot_id?: string;
    status?: JobStatus;
    /** Only jobs that haven't finished (queued, on a pod, or lost). */
    active?: boolean;
    /** One Queue filter: waiting, sending, done or failed. */
    group?: JobGroup;
    type?: JobType;
    /** Only jobs created before this time (for paging back). */
    before?: string;
    limit?: number;
  },
): Job[] {
  const conds = [
    q.project_id ? eq(jobs.projectId, q.project_id) : undefined,
    q.shot_id ? eq(jobs.shotId, q.shot_id) : undefined,
    q.status ? eq(jobs.status, q.status) : undefined,
    q.active ? inArray(jobs.status, ACTIVE_JOB_STATUSES) : undefined,
    q.group ? inArray(jobs.status, JOB_GROUP_STATUSES[q.group]) : undefined,
    typeCondition(db, q.type),
    q.before ? lt(jobs.createdAt, q.before) : undefined,
  ].filter((c) => c !== undefined);
  const rows = db
    .select()
    .from(jobs)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(jobs.createdAt))
    .limit(q.limit ?? 200)
    .all();
  return jobDtos(db, rows);
}

/** How many jobs each Queue filter holds, optionally for one type. */
export function queueCounts(db: Db, type?: JobType): QueueCounts {
  const rows = db
    .select({ status: jobs.status, n: count() })
    .from(jobs)
    .where(typeCondition(db, type))
    .groupBy(jobs.status)
    .all();
  const n = (statuses: JobStatus[]) =>
    rows.filter((r) => statuses.includes(r.status as JobStatus)).reduce((a, r) => a + r.n, 0);
  return {
    held: n(JOB_GROUP_STATUSES.held),
    waiting: n(JOB_GROUP_STATUSES.waiting),
    sending: n(JOB_GROUP_STATUSES.sending),
    done: n(JOB_GROUP_STATUSES.done),
    failed: n(JOB_GROUP_STATUSES.failed),
    lost: n(['lost']),
  };
}

/** Finished clips of a shot, newest first. */
export const listTakes = (db: Db, shotId: string) => {
  getShot(db, shotId);
  return listJobs(db, { shot_id: shotId, status: 'succeeded' });
};

/**
 * Deletes finished takes of a shot for good. The shot keeps everything else; a take in the cut
 * leaves it. Clip files stay until a clean up. Renders still under way are not takes.
 */
export function deleteTakes(db: Db, shotId: string, jobIds: string[], reason?: TakeReason): Shot {
  getShot(db, shotId);
  const ids = [...new Set(jobIds)];
  db.transaction((tx) => {
    const found = tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.shotId, shotId), eq(jobs.status, 'succeeded'), inArray(jobs.id, ids)))
      .all();
    if (found.length !== ids.length) throw notFound('Take');
    // Its upscale is deleted with it, which a pod must not be in the middle of.
    const busy = tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(inArray(jobs.upscaleOf, ids), inArray(jobs.status, ACTIVE_JOB_STATUSES)))
      .get();
    if (busy)
      throw conflict({
        code: 'UPSCALING',
        message: 'A take is being upscaled. Cancel that first, or wait until it is done.',
      });
    if (reason) tx.update(takeLog).set({ reason }).where(inArray(takeLog.jobId, ids)).run();
    tx.delete(jobs).where(inArray(jobs.id, ids)).run();
    refreshShotStatus(tx as unknown as Db, shotId);
  });
  return getShot(db, shotId);
}

/**
 * The written prompt sections, or the shot description. Only a preview falls back to the
 * description: preflight refuses to render a shot without a written prompt.
 */
export function promptText(sections: Record<string, string> | null, description: string): string {
  return (joinPromptSections(sections) || description).trim();
}

export const newSeed = () => randomInt(0, 2 ** 32);

export type ShotPlan = {
  workflow: LoadedWorkflow;
  values: Omit<RunInputs, 'pictures' | 'audios'>;
  pictures: FileRef[];
  audios: FileRef[];
  joins?: JobRow['inputs']['joins'];
  /** Takes it is joined to that are still being rendered. */
  wait?: JobRow['inputs']['wait'];
  guide?: FileRef;
  /** Why the shot's storyboard isn't sent along. */
  boardProblem?: string;
  fast: boolean;
  draft: boolean;
  projectId: string;
};

export function filesFor(db: Db, refs: { url: string; name: string }[]): FileRef[] {
  if (refs.length === 0) return [];
  const shas = refs.map((r) => r.url.split('/').pop()!);
  const rows = db.select().from(blobs).where(inArray(blobs.sha256, shas)).all();
  return refs.map((r, i) => ({
    sha256: shas[i]!,
    filename: r.name,
    mime: rows.find((b) => b.sha256 === shas[i])?.mime ?? 'application/octet-stream',
  }));
}

/**
 * Works out exactly what a shot render would send, or why it can't run. `pending`: renders sent
 * along with it, by shot, that it is built onto when they are done.
 */
export function planShot(
  db: Db,
  shotId: string,
  input: SubmitShotBody,
  pending?: Map<string, string>,
): ShotPlan {
  const b = SubmitSchema.parse(input);
  const shot = getShot(db, shotId);
  const project = db.select().from(projects).where(eq(projects.id, shot.project_id)).get()!;
  const action = shot.style === 'action';
  const workflowId = b.workflow_id ?? shotWorkflowId(db, shot);
  if (!workflowId && action) {
    throw badRequest({
      code: 'NO_ACTION_WORKFLOW',
      message: `${shot.code} is an action shot, but no workflow is chosen for those. Choose one under Action shots in Settings, or set the shot to cuts inside.`,
    });
  }
  if (!workflowId) {
    throw badRequest({
      code: 'NO_WORKFLOW',
      message: 'Choose a shot video workflow, or set a default in Settings.',
    });
  }
  const workflow = loadWorkflow(db, workflowId);
  if (!isShotPurpose(workflow.purpose)) {
    throw badRequest({
      code: 'PURPOSE_MISMATCH',
      message: 'That workflow does not make shot videos.',
    });
  }
  const problems = checkMapping(workflow.mapping, workflow.graph, 'video');
  if (problems.length) {
    throw badRequest({ code: 'MAPPING_INCOMPLETE', message: problems.join('. '), problems });
  }
  // A workflow with few steps is as quick as a draft already.
  const wantsDraft = b.draft ?? getSystemSettings(db).draft_shots;
  if (b.draft && !canDraft(workflow.graph) && !isFewSteps(workflow.graph))
    throw badRequest({
      code: 'DRAFT_WORKFLOW',
      message: `${workflow.name} can’t render drafts. That takes a MiniMax H3 workflow with one sampler and a number of steps.`,
    });
  const written = promptText(shot.prompt_sections, shot.description);
  if (!written) {
    throw badRequest({ code: 'NO_PROMPT', message: 'The shot has no prompt or description yet.' });
  }
  const held = heldTakes(db, shot, pending);
  const draft = wantsDraft && canDraft(workflow.graph);
  const shape = project.frameShape as FrameShape;
  const size = b.size ?? held?.size ?? SIZE_PRESETS[shape][usualSize(shape, draft)]!;
  // The held frames play in the other shot's clip, so this one is that much longer.
  const frames = frameCount(
    workflow.mapping,
    shot.duration_s + ((held?.count ?? 0) * JOIN_FRAMES) / FILM_FPS,
  );
  if (held) {
    if (size.width !== held.size.width || size.height !== held.size.height)
      throw badRequest({
        code: 'JOIN_SIZE',
        message: `${shot.code} joins a take that is ${held.size.width}×${held.size.height}, so it has to be that size too.`,
      });
    if (!h3Sampler(workflow.graph) || !canHold(frames))
      throw badRequest({
        code: 'JOIN_WORKFLOW',
        message: `${workflow.name} can’t join shots. That takes a MiniMax H3 workflow with one sampler, and frames in steps of 17 plus 5 in its mapping.`,
      });
    const { after, before, look } = held.joins ?? {};
    if ([after, before, look].some((t) => t?.clip) && !h3Vaes(workflow.graph))
      throw badRequest({
        code: 'JOIN_WORKFLOW',
        message: `${shot.code} joins a take with no saved data, so the pod reads its video. ${workflow.name} has no H3 video and audio VAE to read it with. Render that take again with the same seed instead.`,
      });
    if (frames > MAX_FRAMES)
      throw badRequest({
        code: 'JOIN_TOO_LONG',
        message: `With the frames it shares, ${shot.code} is longer than H3 can make. Make it ${held.count} second${held.count === 1 ? '' : 's'} shorter.`,
      });
  }
  const guide = guideFor(db, shot, workflow, frames);
  const slots = workflow.mapping.pictures.length;
  const board = boardFor(db, shot, slots);
  const told = board?.ref
    ? { ...shot, prompt_sections: boardPrompt(shot.prompt_sections, board.ref) }
    : shot;
  const sections = guide ? guidePrompt(told, guide) : told.prompt_sections;
  const prompt = promptText(sections, shot.description) || written;
  return {
    workflow,
    projectId: project.id,
    values: {
      prompt,
      width: size.width,
      height: size.height,
      frames,
      seed: b.seed ?? newSeed(),
    },
    pictures: [
      ...filesFor(
        db,
        shot.refs.filter((r) => r.role === 'picture'),
      ).slice(0, slots),
      ...(board?.ref ? [board.ref.file] : []),
    ],
    audios: filesFor(
      db,
      shot.refs.filter((r) => r.role === 'voice'),
    ).slice(0, workflow.mapping.audios.length),
    ...(held?.joins && { joins: held.joins }),
    ...(held?.wait && { wait: held.wait }),
    // The action recipe was settled without the faster attention.
    fast: b.fast ?? (!action && getSystemSettings(db).fast_shots),
    draft,
    ...(guide && { guide: guide.file }),
    ...(board?.problem && { boardProblem: board.problem }),
  };
}

/** The graph a shot would send, with stand-in names for files not uploaded yet. */
export function previewShot(db: Db, workflowId: string, shotId: string) {
  const plan = planShot(db, shotId, { workflow_id: workflowId });
  const name = (f: FileRef) => `studio/${f.sha256.slice(0, 16)}${ext(f)}`;
  const graph: ComfyGraph = applyMapping(plan.workflow.graph, plan.workflow.mapping, {
    ...plan.values,
    pictures: plan.pictures.map(name),
    audios: plan.audios.map(name),
  });
  return {
    workflow_id: plan.workflow.id,
    inputs: { ...plan.values, pictures: plan.pictures, audios: plan.audios },
    graph,
  };
}

export const ext = (f: { mime: string; filename: string }) => {
  const fromName = /\.[a-z0-9]{2,11}$/i.exec(f.filename)?.[0];
  if (fromName) return fromName.toLowerCase();
  const sub = f.mime.split('/')[1] ?? 'bin';
  return '.' + (sub === 'jpeg' ? 'jpg' : sub === 'mpeg' ? 'mp3' : sub);
};

function setShotStatus(db: Db, shotId: string, status: ShotStatus) {
  db.update(shots).set({ status, updatedAt: now() }).where(eq(shots.id, shotId)).run();
}

/** Makes a shot render job: queued for the pods now, or staged in a batch for later. */
export function createShotJob(
  db: Db,
  shotId: string,
  input: SubmitShotBody,
  opts: {
    status?: 'queued' | 'staged';
    batchId?: string | null;
    pending?: Map<string, string>;
  } = {},
): Job {
  const pf = preflight(db, shotId, input, opts.pending);
  if (!pf.ok) {
    const first = pf.problems[0]!;
    throw badRequest({ code: first.code, message: first.message, problems: pf.problems });
  }
  const plan = planShot(db, shotId, input, opts.pending);
  const status = opts.status ?? 'queued';
  const id = newId('job');
  db.transaction((tx) => {
    tx.insert(jobs)
      .values({
        id,
        kind: 'shot_video',
        projectId: plan.projectId,
        shotId,
        workflowId: plan.workflow.id,
        status,
        seed: plan.values.seed,
        width: plan.values.width,
        height: plan.values.height,
        frames: plan.values.frames ?? null,
        prompt: plan.values.prompt,
        inputs: {
          pictures: plan.pictures,
          audios: plan.audios,
          ...(plan.joins && { joins: plan.joins }),
          ...(plan.wait && { wait: plan.wait, run: true }),
          fast: plan.fast,
          ...(plan.draft && { draft: true }),
          ...(plan.guide && { guide: plan.guide }),
        },
        outputs: [],
        batchId: opts.batchId ?? null,
        createdAt: now(),
      })
      .run();
    // Whichever way it got here, it takes the place of the shot's render on hold.
    for (const j of tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.shotId, shotId), eq(jobs.kind, 'shot_video'), eq(jobs.status, 'held')))
      .all())
      if (j.inputs.hold && !j.inputs.hold.manual) tx.delete(jobs).where(eq(jobs.id, j.id)).run();
    if (status === 'queued') setShotStatus(tx as unknown as Db, shotId, 'queued');
  });
  if (status === 'queued') replaceLost(db, id);
  recordRepairs(db, { jobId: id, shotId, projectId: plan.projectId }, promptRepairs(db, shotId));
  return getJob(db, id);
}

/**
 * A queued render takes the place of its shot's renders that were lost with their pod, or one of
 * those would carry on beside it if the pod came back. Shots that wait for a lost take wait for
 * the new one, when it is as big as they were lined up for.
 */
export function replaceLost(db: Db, id: string) {
  const r = jobRow(db, id);
  if (!r.shotId) return;
  const lost = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.shotId, r.shotId), eq(jobs.kind, 'shot_video'), eq(jobs.status, 'lost')))
    .all()
    .filter((j) => !j.inputs.part);
  if (!lost.length) return;
  db.transaction((t) => {
    const tx = t as unknown as Db;
    for (const old of lost) {
      if (old.width === r.width && old.height === r.height)
        for (const j of waitingOn(tx, old.id)) {
          const wait = { ...j.inputs.wait };
          if (wait.after?.job_id === old.id) wait.after = { ...wait.after, job_id: id };
          if (wait.before?.job_id === old.id) wait.before = { ...wait.before, job_id: id };
          tx.update(jobs)
            .set({ inputs: { ...j.inputs, wait } })
            .where(eq(jobs.id, j.id))
            .run();
        }
      finishJob(tx, old.id, 'canceled');
    }
  });
}

export const submitShot = (db: Db, shotId: string, input: SubmitShotBody): Job =>
  createShotJob(db, shotId, input);

/**
 * Sends every shot of the unbroken take a shot is in that still needs a render. Each one waits
 * for the shots it is made from, then starts on their new takes. If one can't render, none is sent.
 */
export function submitRun(db: Db, shotId: string): Job[] {
  const { todo, coming } = joinedRun(db, getShot(db, shotId));
  if (!todo.length)
    throw conflict({
      code: 'NOTHING_TO_RENDER',
      message: 'Every shot of this take is rendered or on its way.',
    });
  const ids = db.transaction((tx) => {
    const pending = new Map(coming);
    return todo.map((s) => {
      try {
        const { id } = createShotJob(tx as unknown as Db, s.id, {}, { pending });
        pending.set(s.id, id);
        return id;
      } catch (e) {
        const d = (e as { detail?: { code?: string; message?: string } }).detail;
        if (!d?.code) throw e;
        throw badRequest({
          ...d,
          message: `${s.code} can’t render yet, so nothing was sent. ${d.message}`,
        });
      }
    });
  });
  return ids.map((id) => getJob(db, id));
}

export const H3 = { minS: 4, maxS: 15, maxChars: 7000, maxPictures: 9, maxVoices: 3 };

/**
 * Can the shot render as things stand? Checks the workflow, prompt, references and the H3
 * limits. Stage and submit run the same check.
 */
export function preflight(
  db: Db,
  shotId: string,
  input: SubmitShotBody = {},
  pending?: Map<string, string>,
): Preflight {
  const shot = getShot(db, shotId);
  const problems: PreflightProblem[] = [];
  const warnings: PreflightProblem[] = [];
  let plan: ShotPlan | undefined;
  try {
    plan = planShot(db, shotId, input, pending);
  } catch (e) {
    const d = (e as { detail?: { code?: string; message?: string } }).detail;
    if (!d?.code) throw e;
    // Said below, for shots with a description too.
    if (d.code !== 'NO_PROMPT') problems.push({ code: d.code, message: d.message ?? d.code });
  }
  if (shot.duration_s < H3.minS || shot.duration_s > H3.maxS) {
    problems.push({
      code: 'BAD_DURATION',
      message: `Shots run ${H3.minS} to ${H3.maxS} seconds; this one is ${shot.duration_s}.`,
    });
  }
  const refRows = db.select().from(shotRefs).where(eq(shotRefs.shotId, shotId)).all();
  if (refRows.length > shot.refs.length) {
    problems.push({
      code: 'REF_NOT_IN_PROJECT',
      message: `${refRows.length - shot.refs.length} reference${refRows.length - shot.refs.length === 1 ? ' is' : 's are'} not in the project any more. Bring the asset back in or take it off the shot.`,
    });
  }
  for (const row of refRows) {
    const ref = shot.refs.find((r) => r.asset_id === row.assetId);
    if (row.picture && ref && !ref.picture)
      warnings.push({
        code: 'PICTURE_GONE',
        message: `This shot was set to use the ${row.picture} picture of ${ref.name}, which the version in this project doesn't have. It sends the usual picture instead.`,
      });
  }
  const pictures = shot.refs.filter((r) => r.role === 'picture');
  const voices = shot.refs.filter((r) => r.role === 'voice');
  if (pictures.length > H3.maxPictures)
    problems.push({
      code: 'TOO_MANY_PICTURES',
      message: `H3 takes up to ${H3.maxPictures} pictures; this shot has ${pictures.length}.`,
    });
  if (voices.length > H3.maxVoices)
    problems.push({
      code: 'TOO_MANY_VOICES',
      message: `H3 takes up to ${H3.maxVoices} voices; this shot has ${voices.length}.`,
    });
  if (voices.length && !pictures.length)
    problems.push({
      code: 'VOICE_WITHOUT_PICTURE',
      message: 'A voice needs at least one picture.',
    });
  const text = joinPromptSections(shot.prompt_sections);
  if (text.length > H3.maxChars)
    problems.push({
      code: 'PROMPT_TOO_LONG',
      message: `The prompt is ${text.length.toLocaleString('en-US')} characters; H3 takes ${H3.maxChars.toLocaleString('en-US')}.`,
    });
  if (!text) {
    const suggested = db
      .select({ id: proposals.id })
      .from(proposals)
      .where(
        and(
          eq(proposals.shotId, shotId),
          eq(proposals.kind, 'set_prompt'),
          eq(proposals.status, 'pending'),
        ),
      )
      .get();
    problems.push({
      code: 'NO_PROMPT',
      message: suggested
        ? 'The Director’s prompt is waiting for your approval. Accept it in the chat before rendering.'
        : 'No H3 prompt is written yet. Write it before rendering.',
    });
    // Said before the prompt is written, because the prompt has to name the voice.
    const heard = lackingVoice(db, shot).map((a) => a.name);
    const voice = heard.length ? lackedVoice(heard) : voiceWarning({ voices }, shot.description);
    if (voice) warnings.push(voice);
  }
  const sides = joinedSides(db, shot);
  const beside = [sides.after, sides.before].filter((s) => !!s);
  if (text && beside.length) {
    const blind = unpromptedJoins(db, shot);
    if (blind.length)
      problems.push({
        code: 'JOIN_PROMPT',
        message: `This prompt was written before ${shot.code} became one take with ${blind.map((s) => s.code).join(' and ')}, so it may start or end on another view. Write it again, or edit and save it.`,
      });
    const places = pictures.filter((r) => r.kind === 'scene').map((r) => r.name);
    if (places.length)
      warnings.push({
        code: 'JOIN_PLACE',
        message: `The frames ${shot.code} shares already show the place. The picture of ${places.join(' and ')} can pull the camera to its own view, so take it off unless the shot moves somewhere new.`,
      });
  }
  // The prompt guide: identity, reference labels and the action-slot rules.
  // Tags are checked against the files the job sends, slot by slot.
  const guide = checkShotPrompt(
    db,
    shot,
    shot.prompt_sections,
    plan && { pictures: plan.pictures.length, audios: plan.audios.length },
  );
  problems.push(...guide.problems, ...lookProblems(db, shot));
  warnings.push(...guide.warnings);
  const worn = cardClothes(db, shot);
  if (worn.length)
    warnings.push({
      code: 'CARD_CLOTHES',
      message: `The shot card names clothes that the library picture doesn't show: “${worn.join(', ')}”. The prompt writer leaves them out. Take them off the card.`,
    });
  const unseen = castWithoutPicture(db, shot);
  if (unseen.length)
    warnings.push({
      code: 'CAST_MISSING',
      message: `The shot card has ${nameList(unseen)} in the frame, but no picture of ${nameList(unseen)} is on the shot, so H3 would make up a stranger. Add ${nameList(unseen)} to the pictures and write the prompt again, or change the card.`,
    });
  if (shot.card_stale)
    warnings.push({
      code: 'CARD_JOIN',
      message: `${shot.card_stale} Update the card on Direct, then write the prompt again.`,
    });
  if (text && cardsChanged(db, shotId))
    warnings.push({
      code: 'CARD_PROMPT',
      message:
        'The scene card or shot card changed after this prompt was saved. Write the prompt again to follow it.',
    });
  if (text && guidePromptStale(db, shot))
    warnings.push({
      code: 'BLOCKOUT_PROMPT',
      message:
        'This prompt was written before the blockout, so its camera and staging may say something else. Write it again, or edit and save it.',
    });
  if (plan?.boardProblem)
    warnings.push({ code: 'STORYBOARD_NOT_SENT', message: plan.boardProblem });
  if (plan) {
    const { width, height } = plan.values;
    if (!fitsH3({ width, height }))
      warnings.push({
        code: 'SIZE_NOT_32',
        message:
          plan.joins || plan.wait
            ? `${width}×${height} isn't in multiples of 32, which H3 expects. ${shot.code} keeps it because it joins a take of that size; render that take again at a size like 1344×768 to change both.`
            : `${width}×${height} isn't in multiples of 32, which H3 expects. Pick a size like 1344×768.`,
      });
    const slots = plan.workflow.mapping;
    if (pictures.length > slots.pictures.length)
      warnings.push({
        code: 'PICTURES_DROPPED',
        message: `The workflow has ${slots.pictures.length} picture slot${slots.pictures.length === 1 ? '' : 's'}; ${pictures.length - slots.pictures.length} picture${pictures.length - slots.pictures.length === 1 ? ' is' : 's are'} left out.`,
      });
    if (voices.length > slots.audios.length)
      warnings.push({
        code: 'VOICES_DROPPED',
        message: `The workflow has ${slots.audios.length} voice slot${slots.audios.length === 1 ? '' : 's'}; ${voices.length - slots.audios.length} voice${voices.length - slots.audios.length === 1 ? ' is' : 's are'} left out.`,
      });
  }
  const ready = db
    .select({ id: pods.id })
    .from(pods)
    .where(inArray(pods.state, ['ready', 'unknown']))
    .all();
  if (ready.length === 0)
    warnings.push({ code: 'NO_POD', message: 'No pod is working, so it would wait in the queue.' });
  return { shot_id: shot.id, code: shot.code, ok: problems.length === 0, problems, warnings };
}

/** Another take of the same shot with the same workflow version and size; a new seed unless kept. */
export function redoJob(db: Db, id: string, input: RedoBody): Job {
  const b = RedoSchema.parse(input);
  const r = jobRow(db, id);
  if (r.kind === 'test') {
    const copy = newId('job');
    db.insert(jobs)
      .values({
        id: copy,
        kind: 'test',
        workflowId: r.workflowId,
        status: 'queued',
        seed: b.same_seed ? r.seed : newSeed(),
        width: b.size?.width ?? r.width,
        height: b.size?.height ?? r.height,
        frames: r.frames,
        prompt: r.prompt,
        inputs: r.inputs,
        outputs: [],
        createdAt: now(),
      })
      .run();
    return getJob(db, copy);
  }
  if (r.kind === 'upscale' && r.upscaleOf)
    return upscaleTake(db, r.upscaleOf, { method: r.inputs.upscale?.flash?.method });
  if (r.kind !== 'shot_video' || !r.shotId) {
    throw badRequest({
      code: 'NOT_A_SHOT',
      message: 'Only shots and tests can be made again here. Remake pictures in Build an asset.',
    });
  }
  if (r.inputs.part) return insertPart(db, r, r.inputs.part, b.same_seed ? r.seed : newSeed());
  return createShotJob(db, r.shotId, {
    workflow_id: r.workflowId,
    size: b.size ?? { width: r.width, height: r.height },
    draft: !!r.inputs.draft,
    ...(b.same_seed && { seed: r.seed, fast: !!r.inputs.fast }),
  });
}

type Part = NonNullable<JobRow['inputs']['part']>;

/** Queues a job that sends what `r` sent, with only `part` made again. */
function insertPart(db: Db, r: JobRow, part: Part, seed: number, prompt = r.prompt): Job {
  const { pictures, audios, joins, guide, draft } = r.inputs;
  const id = newId('job');
  db.insert(jobs)
    .values({
      ...{ id, kind: 'shot_video', status: 'queued', seed, prompt, createdAt: now(), outputs: [] },
      ...{ projectId: r.projectId, shotId: r.shotId, workflowId: r.workflowId },
      ...{ width: r.width, height: r.height, frames: r.frames },
      // The clip is as long as before, so the film leaves out the same ends.
      ...{ trimStartS: r.trimStartS, trimEndS: r.trimEndS },
      inputs: {
        ...{ pictures, audios, part },
        ...(joins && { joins }),
        ...(guide && { guide }),
        ...(draft && { draft }),
        fast: getSystemSettings(db).fast_shots,
      },
    })
    .run();
  refreshShotStatus(db, r.shotId!);
  return getJob(db, id);
}

/** The upscale of a take that counts: under way or finished. */
const liveUpscale = (db: Db, takeId: string) =>
  db
    .select()
    .from(jobs)
    .where(
      and(eq(jobs.upscaleOf, takeId), inArray(jobs.status, [...ACTIVE_JOB_STATUSES, 'succeeded'])),
    )
    .get();

/** The size a finished take would be upscaled to, or why it can't be. */
export function upscalePlan(db: Db, r: JobRow, shape: FrameShape) {
  if (r.kind !== 'shot_video' || r.status !== 'succeeded' || !r.shotId)
    throw badRequest({ code: 'NOT_A_TAKE', message: 'Choose a finished take of a shot.' });
  const size = upscaleSize(r, shape);
  if (!size)
    throw badRequest({
      code: 'BIG_ENOUGH',
      message: `This take is ${r.width}×${r.height}, which fills a full HD film already.`,
    });
  // Only the take's own latent keeps it the same take. Its video would be a copy of a copy.
  if (!r.takeData)
    throw badRequest({
      code: 'NO_TAKE_DATA',
      message:
        'This take has no saved latent, and upscales are only made from those. Render it again with the same seed first.',
    });
  const w = loadWorkflow(db, r.workflowId);
  if (!canUpscale(w.graph) || !canHold(r.frames ?? undefined))
    throw badRequest({
      code: 'UPSCALE_WORKFLOW',
      message: `Takes of ${w.name} can’t be upscaled. That needs a MiniMax H3 workflow with one sampler and a number of steps, and frames in steps of 17 plus 5 in its mapping.`,
    });
  return { size, file: r.takeData, shotId: r.shotId };
}

/** The size FlashVSR would make of a finished take, or why it can't. It needs only the video. */
export function flashPlan(r: JobRow, shape: FrameShape) {
  const file = r.outputs.find((o) => o.mime.startsWith('video/'));
  if (r.kind !== 'shot_video' || r.status !== 'succeeded' || !r.shotId || !file)
    throw badRequest({ code: 'NOT_A_TAKE', message: 'Choose a finished take of a shot.' });
  const size = flashSize(r, shape);
  if (!size)
    throw badRequest({
      code: 'BIG_ENOUGH',
      message: `This take is ${r.width}×${r.height}, which fills a 1440p film already.`,
    });
  const { sha256, filename, mime } = file;
  return { size, file: { sha256, filename, mime }, shotId: r.shotId };
}

/**
 * Draws a finished take again at a size that fills a full HD film, from its saved latent and with
 * its own prompt and seed: the same action, faces and sound, with more detail. The take stays as
 * it is, and the film plays the bigger copy. FlashVSR does it from the finished video instead.
 */
export function upscaleTake(db: Db, id: string, body: UpscaleBody = {}): Job {
  const { method } = UpscaleSchema.parse(body);
  const r = jobRow(db, id);
  const project = db.select().from(projects).where(eq(projects.id, r.projectId!)).get();
  if (!project) throw notFound('Project');
  const shape = project.frameShape as FrameShape;
  const { size, file, shotId } = method === 'h3' ? upscalePlan(db, r, shape) : flashPlan(r, shape);
  const made = liveUpscale(db, id);
  if (made)
    throw conflict({
      code: 'UPSCALED',
      message:
        made.status === 'succeeded'
          ? 'This take is upscaled already. Remove that one first to make it again.'
          : 'This take is being upscaled already.',
    });
  const upscale: NonNullable<JobRow['inputs']['upscale']> = { job_id: id, shot_id: shotId, file };
  const copy = newId('job');
  const common = {
    ...{ id: copy, kind: 'upscale', status: 'queued', createdAt: now(), outputs: [] },
    ...{ projectId: r.projectId, workflowId: r.workflowId, upscaleOf: id },
    ...{ seed: r.seed, frames: r.frames, ...size },
  };
  const insert = (job: typeof jobs.$inferInsert) => {
    db.transaction((tx) => {
      tx.delete(jobs).where(eq(jobs.upscaleOf, id)).run();
      tx.insert(jobs).values(job).run();
    });
    return getJob(db, copy);
  };
  if (method !== 'h3') {
    const flash = { method, from: { width: r.width, height: r.height } };
    const inputs = { pictures: [], audios: [], upscale: { ...upscale, flash } };
    // It works from the picture alone, with no prompt.
    return insert({ ...common, prompt: '', inputs });
  }
  const { pictures, audios, joins, guide, draft, fast } = r.inputs;
  // The frames it shares with a joined take come from that take's bigger copy, so they match.
  const beside = (joined?: { job_id: string }) => {
    const up = joined && liveUpscale(db, joined.job_id);
    // FlashVSR leaves no latent to take frames from.
    if (!up || up.inputs.upscale?.flash) return undefined;
    return up.width === size.width && up.height === size.height ? up : undefined;
  };
  const start = beside(joins?.after);
  const end = beside(joins?.before);
  if (start) {
    const drop = joins!.after!.drop;
    if (start.takeData) upscale.start = { file: start.takeData, drop };
    else if (start.status !== 'succeeded') upscale.wait = { start: { job_id: start.id, drop } };
  }
  if (end) {
    const skip = joins!.before!.skip;
    if (end.takeData) upscale.end = { file: end.takeData, skip };
    else if (end.status !== 'succeeded')
      upscale.wait = { ...upscale.wait, end: { job_id: end.id, skip } };
  }
  return insert({
    ...{ ...common, prompt: r.prompt },
    inputs: {
      ...{ pictures, audios, fast, upscale },
      ...(guide && { guide }),
      ...(draft && { draft }),
    },
  });
}

/** Gives a finished upscale to the ones that keep some of its frames. They end too if it did. */
function tellUpscales(db: Db, id: string) {
  const r = jobRow(db, id);
  const waiting = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, 'upscale'), eq(jobs.status, 'queued')))
    .all();
  for (const j of waiting) {
    const { wait, ...upscale } = j.inputs.upscale!;
    const { start, end } = wait ?? {};
    if (start?.job_id !== id && end?.job_id !== id) continue;
    if (r.status !== 'succeeded') {
      const status = r.status === 'canceled' ? 'canceled' : 'failed';
      const error = `It keeps frames of the take it is joined to, and that upscale ${status === 'failed' ? 'failed' : 'was canceled'}. Upscale that take first, then this one.`;
      finishJob(db, j.id, status, { error }, null);
      continue;
    }
    const left: typeof wait = {};
    if (start?.job_id === id) {
      if (r.takeData) upscale.start = { file: r.takeData, drop: start.drop };
    } else if (start) left.start = start;
    if (end?.job_id === id) {
      if (r.takeData) upscale.end = { file: r.takeData, skip: end.skip };
    } else if (end) left.end = end;
    const waits = !!(left.start || left.end);
    db.update(jobs)
      .set({ inputs: { ...j.inputs, upscale: { ...upscale, ...(waits && { wait: left }) } } })
      .where(eq(jobs.id, j.id))
      .run();
  }
}

/** Goes back to a take as it was rendered. */
export function removeUpscale(db: Db, id: string): Job {
  const up = liveUpscale(db, id);
  if (up && up.status !== 'succeeded')
    throw conflict({
      code: 'UPSCALING',
      message: 'This take is being upscaled. Cancel that first.',
    });
  db.delete(jobs).where(eq(jobs.upscaleOf, id)).run();
  return getJob(db, id);
}

/**
 * Another take that keeps this one, its sound included, and makes only some of its frames again.
 * The frames it shares with a joined shot stay, or the join would jump.
 */
export function redoPart(db: Db, id: string, b: RedoPartBody): Job {
  const r = jobRow(db, id);
  const take =
    r.kind === 'shot_video' && r.status === 'succeeded' && r.shotId && heldTake(r, r.shotId);
  if (!take) throw badRequest({ code: 'NOT_A_TAKE', message: 'Choose a finished take of a shot.' });
  const w = loadWorkflow(db, r.workflowId);
  if (!h3Sampler(w.graph) || !r.frames || !canHold(r.frames))
    throw badRequest({
      code: 'PART_WORKFLOW',
      message: `${w.name} can’t make part of a take again. That takes a MiniMax H3 workflow with one sampler, and frames in steps of 17 plus 5 in its mapping.`,
    });
  if (take.clip && !h3Vaes(w.graph))
    throw badRequest({
      code: 'PART_WORKFLOW',
      message: `This take has no saved data, and ${w.name} has no H3 video and audio VAE to read its video with. Render another take instead.`,
    });
  const from = r.inputs.joins?.after ? JOIN_FRAMES : 0;
  const to = r.frames - 1 - (r.inputs.joins?.before ? JOIN_FRAMES : 0);
  if (b.first > b.last || b.first < from || b.last > to)
    throw badRequest({
      code: 'BAD_PART',
      message: `Choose a part between ${(from / FILM_FPS).toFixed(1)} and ${((to + 1) / FILM_FPS).toFixed(1)} seconds.${from || to < r.frames - 1 ? ' The frames it shares with a joined shot have to stay.' : ''}`,
    });
  if (b.first === 0 && b.last === r.frames - 1)
    throw badRequest({
      code: 'BAD_PART',
      message: 'That is the whole take. Render another take instead.',
    });
  return insertPart(db, r, { ...take, first: b.first, last: b.last }, newSeed(), b.prompt);
}

/** Chooses the take used in the cut (null takes the shot out of the cut). */
export function setCut(db: Db, shotId: string, jobId: string | null): Shot {
  getShot(db, shotId);
  if (jobId) {
    const j = jobRow(db, jobId);
    if (j.shotId !== shotId || j.status !== 'succeeded') {
      throw badRequest({ code: 'NOT_A_TAKE', message: 'Choose a finished take of this shot.' });
    }
  }
  db.transaction((tx) => {
    tx.update(shots).set({ cutJobId: jobId, updatedAt: now() }).where(eq(shots.id, shotId)).run();
    tx.update(takeLog)
      .set({ chosenAt: null })
      .where(and(eq(takeLog.shotId, shotId), isNull(takeLog.deletedAt)))
      .run();
    if (jobId) tx.update(takeLog).set({ chosenAt: now() }).where(eq(takeLog.jobId, jobId)).run();
  });
  return getShot(db, shotId);
}

export function testWorkflow(db: Db, workflowId: string, input: TestWorkflowBody): Job {
  const b = TestSchema.parse(input);
  const w = loadWorkflow(db, workflowId);
  const kind = purposeKind(w.purpose);
  const problems = checkMapping(w.mapping, w.graph, kind);
  if (problems.length) {
    throw badRequest({ code: 'MAPPING_INCOMPLETE', message: problems.join('. '), problems });
  }
  const size =
    b.size ?? (kind === 'video' ? SIZE_PRESETS['16:9'][2]! : { width: 1024, height: 1024 });
  const id = newId('job');
  db.insert(jobs)
    .values({
      id,
      kind: 'test',
      workflowId,
      status: 'queued',
      seed: b.seed ?? newSeed(),
      width: size.width,
      height: size.height,
      frames: kind === 'video' ? frameCount(w.mapping, b.duration_s) : null,
      prompt: b.prompt,
      inputs: {
        pictures: [],
        audios: [],
        ...(kind === 'audio' && {
          music: { name: 'Test', lyrics: '', duration_s: Math.round(b.duration_s) },
        }),
      },
      outputs: [],
      createdAt: now(),
    })
    .run();
  return getJob(db, id);
}

export function patchJob(db: Db, id: string, note: string): Job {
  jobRow(db, id);
  db.update(jobs).set({ note }).where(eq(jobs.id, id)).run();
  return getJob(db, id);
}

/** Records a job's end and moves its shot's status along. */
export function finishJob(
  db: Db,
  id: string,
  status: 'succeeded' | 'failed' | 'canceled',
  patch: Partial<Pick<JobRow, 'error' | 'outputs' | 'takeData'>> = {},
  /** null: something else already told of it. */
  problem: ProblemKind | null = 'job_failed',
) {
  const r = jobRow(db, id);
  if (
    r.status !== 'staged' &&
    r.status !== 'held' &&
    !ACTIVE_JOB_STATUSES.includes(r.status as JobStatus)
  )
    return;
  db.update(jobs)
    .set({ status, finishedAt: now(), ...patch })
    .where(eq(jobs.id, id))
    .run();
  if (r.shotId) refreshShotStatus(db, r.shotId);
  if (r.kind === 'shot_video') tellWaiting(db, id);
  if (r.kind === 'storyboard') tellPanels(db, id);
  if (r.kind === 'upscale') tellUpscales(db, id);
  if (status === 'succeeded' && r.kind === 'music' && patch.outputs) {
    try {
      saveMusic(db, r, patch.outputs);
    } catch (e) {
      recordProblem(db, {
        kind: 'job_failed',
        message: `The track finished but could not be added to the Library: ${(e as Error).message}`,
        jobId: id,
        podId: r.podId,
        projectId: r.projectId,
        shotId: null,
      });
    }
  }
  if (status === 'failed' && problem) {
    recordProblem(db, {
      kind: problem,
      message: patch.error ?? r.error ?? 'The render failed.',
      jobId: id,
      podId: r.podId,
      projectId: r.projectId,
      shotId: r.shotId ?? r.inputs.upscale?.shot_id ?? null,
    });
  }
}

/** Renders not sent yet that are made from the take this job makes. */
const waitingOn = (db: Db, id: string) =>
  db
    .select()
    .from(jobs)
    .where(inArray(jobs.status, ['staged', 'queued']))
    .all()
    .filter((j) => j.inputs.wait?.after?.job_id === id || j.inputs.wait?.before?.job_id === id);

/**
 * Passes a job's end on to the ones that wait for its take: they are built onto it now, or end
 * too. The takes of a joined run go in the cut by themselves where the shot has none there.
 */
function tellWaiting(db: Db, id: string) {
  const r = jobRow(db, id);
  const waiting = waitingOn(db, id);
  if (r.status === 'succeeded' && r.shotId && (waiting.length || r.inputs.run)) {
    if (!getShot(db, r.shotId).cut_job_id) setCut(db, r.shotId, id);
  }
  const code = (r.shotId && shotCodes(db, [r.projectId!]).get(r.shotId)) || 'the other shot';
  for (const j of waiting) {
    if (r.status !== 'succeeded') {
      const status = r.status as 'failed' | 'canceled';
      const error = `It is made from the take of ${code}, and that render ${status === 'failed' ? 'failed' : 'was canceled'}. Render ${code} first, then this shot.`;
      finishJob(db, j.id, status, { error }, null);
      continue;
    }
    const inputs = joinArrived(db, j.inputs, r);
    const w = loadWorkflow(db, j.workflowId);
    const { after, before, look } = inputs?.joins ?? {};
    if (!inputs || ([after, before, look].some((t) => t?.clip) && !h3Vaes(w.graph))) {
      const error = `The take of ${code} came back without saved data, and ${w.name} can’t read its video. Check the pod has the studio’s nodes, then render ${code} again.`;
      finishJob(db, j.id, 'failed', { error });
      continue;
    }
    db.update(jobs).set({ inputs }).where(eq(jobs.id, j.id)).run();
  }
}

/** Gives a finished panel to the ones that wait to be drawn from it. They end too when it has none. */
function tellPanels(db: Db, id: string) {
  const r = jobRow(db, id);
  const waiting = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, 'storyboard'), eq(jobs.status, 'queued')))
    .all()
    .filter((j) => j.inputs.panel?.after?.job_id === id);
  const out = r.status === 'succeeded' && pickOutput(r);
  for (const j of waiting) {
    const { after, ...panel } = j.inputs.panel!;
    if (!out) {
      const status = r.status === 'canceled' ? 'canceled' : 'failed';
      const error = `It is drawn from panel ${after!.number}, and that one ${status === 'failed' ? 'failed' : 'was canceled'}. Draw panel ${after!.number} first, then this one.`;
      finishJob(db, j.id, status, { error }, null);
      continue;
    }
    const pictures = [...j.inputs.pictures, panelFile(out, after!.number)];
    db.update(jobs)
      .set({ inputs: { ...j.inputs, pictures, panel } })
      .where(eq(jobs.id, j.id))
      .run();
  }
}

/**
 * A shot shows the state of its newest job: queued or running while any is, else its latest
 * result. A render lost with its pod counts as failed, so the shot can be rendered again.
 */
export function refreshShotStatus(db: Db, shotId: string) {
  const list = db
    .select({ status: jobs.status })
    .from(jobs)
    .where(and(eq(jobs.shotId, shotId), notInArray(jobs.status, ['canceled', 'staged', 'held'])))
    .orderBy(desc(jobs.createdAt))
    .all();
  let status: ShotStatus;
  if (list.some((j) => (ON_POD_STATUSES as string[]).includes(j.status))) status = 'running';
  else if (list.some((j) => j.status === 'queued')) status = 'queued';
  else if (list.some((j) => j.status === 'succeeded')) status = 'succeeded';
  else if (list[0]?.status === 'failed' || list[0]?.status === 'lost') status = 'failed';
  else status = 'approved';
  setShotStatus(db, shotId, status);
}

export function cancelableJob(db: Db, id: string): JobRow {
  const r = jobRow(db, id);
  if (
    r.status !== 'staged' &&
    r.status !== 'held' &&
    !ACTIVE_JOB_STATUSES.includes(r.status as JobStatus)
  ) {
    throw conflict({ code: 'JOB_FINISHED', message: `The job already ${r.status}.` });
  }
  return r;
}

/** Queues one picture from an image workflow, for the asset builder. */
export function queueImageJob(
  db: Db,
  o: {
    workflowId: string;
    kind: 'asset_look' | 'asset_view' | 'storyboard';
    projectId: string | null;
    prompt: string;
    pictures: FileRef[];
    size?: { width: number; height: number };
    /** `held`: lined up until a look is approved; it never goes to a pod while held. */
    status?: 'queued' | 'held';
    /** Make only these named outputs (one view of a character sheet). */
    only?: string[];
    /** The storyboard panel it draws. */
    panel?: JobRow['inputs']['panel'];
  },
): string {
  const w = loadWorkflow(db, o.workflowId);
  const problems = checkMapping(w.mapping, w.graph, 'image');
  if (problems.length) {
    throw badRequest({ code: 'MAPPING_INCOMPLETE', message: problems.join('. '), problems });
  }
  const id = newId('job');
  const size = o.size ?? { width: 1024, height: 1024 };
  db.insert(jobs)
    .values({
      id,
      kind: o.kind,
      projectId: o.projectId,
      workflowId: o.workflowId,
      status: o.status ?? 'queued',
      seed: newSeed(),
      width: size.width,
      height: size.height,
      frames: null,
      prompt: o.prompt,
      inputs: {
        pictures: o.pictures.slice(0, w.mapping.pictures.length),
        audios: [],
        ...(o.only && { only: o.only }),
        ...(o.panel && { panel: o.panel }),
      },
      outputs: [],
      createdAt: now(),
    })
    .run();
  return id;
}

/**
 * Queues music tracks with the music workflow (the project's default unless one is given).
 * Each finished track becomes a music asset in the Library.
 */
export function queueMusicJobs(db: Db, input: MakeMusicBody): Job[] {
  const b = MakeMusicSchema.parse(input);
  if (b.project_id && !db.select().from(projects).where(eq(projects.id, b.project_id)).get())
    throw notFound('Project');
  const workflowId =
    b.workflow_id ??
    (b.project_id ? projectDefaults(db, b.project_id).effective.music : globalDefaults(db).music);
  if (!workflowId) {
    throw badRequest({
      code: 'NO_WORKFLOW',
      message: 'Choose a music workflow in Settings first.',
    });
  }
  const w = loadWorkflow(db, workflowId);
  if (w.purpose !== 'music') {
    throw badRequest({ code: 'WRONG_PURPOSE', message: 'That workflow does not make music.' });
  }
  const problems = checkMapping(w.mapping, w.graph, 'audio');
  if (problems.length) {
    throw badRequest({ code: 'MAPPING_INCOMPLETE', message: problems.join('. '), problems });
  }
  const ids: string[] = [];
  for (let i = 0; i < b.count; i++) {
    const id = newId('job');
    db.insert(jobs)
      .values({
        id,
        kind: 'music',
        projectId: b.project_id ?? null,
        workflowId,
        status: 'queued',
        seed: newSeed(),
        width: 0,
        height: 0,
        frames: null,
        prompt: b.style,
        inputs: {
          pictures: [],
          audios: [],
          music: {
            name: b.count > 1 ? `${b.name} ${i + 1}` : b.name,
            lyrics: b.lyrics,
            duration_s: b.duration_s,
            ...(b.project_id && { project_id: b.project_id }),
          },
        },
        outputs: [],
        createdAt: now(),
      })
      .run();
    ids.push(id);
  }
  return ids.map((id) => getJob(db, id));
}

/** A finished music job: each track it saved goes into the Library (and its project). */
function saveMusic(db: Db, r: JobRow, outputs: NonNullable<JobRow['outputs']>) {
  const m = r.inputs.music;
  if (!m) return;
  const lyrics = m.lyrics.trim();
  const notes = [`Style: ${r.prompt}`, lyrics ? `Lyrics:\n${lyrics}` : 'Instrumental'].join('\n\n');
  outputs
    .filter((o) => o.mime.startsWith('audio/'))
    .forEach((o, i, all) =>
      importAsset(db, {
        kind: 'music',
        name: all.length > 1 ? `${m.name} (${i + 1})` : m.name,
        notes,
        tags: ['music'],
        ...(m.project_id && { projectId: m.project_id }),
        file: { sha256: o.sha256, bytes: o.bytes, mime: o.mime, filename: o.filename },
      }),
    );
}
