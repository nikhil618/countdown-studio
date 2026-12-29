import { z } from 'zod';
import { JobJoins } from './join.js';
import { FrameShape } from './models.js';

// ---------- Pods ----------

export const PodAuth = z.enum(['none', 'basic', 'bearer']);
export type PodAuth = z.infer<typeof PodAuth>;

export const PodState = z.enum(['unknown', 'ready', 'offline', 'auth_failed', 'no_password']);
export type PodState = z.infer<typeof PodState>;

export const WorkflowCheck = z.object({
  workflow_id: z.string(),
  name: z.string(),
  missing_nodes: z.array(z.string()),
  missing_models: z.array(z.string()),
  /** The pod has the studio's own nodes, which save take data and join shots. */
  studio_nodes: z.boolean().optional(),
  /** They are recent enough to join takes without saved data and to hold a look. */
  studio_extras: z.boolean().optional(),
  /** They can make only part of a take again. */
  studio_redo: z.boolean().optional(),
  /** ComfyUI is new enough for the faster H3 attention. */
  sparse_attention: z.boolean().optional(),
  /** The H3 video VAE with the retrained decoder, by its name on the pod; null without it. */
  mt_vae: z.string().nullish(),
  /** A default, or needed by a job that isn't finished. False: missing pieces don't matter now. */
  in_use: z.boolean().optional(),
});
export type WorkflowCheck = z.infer<typeof WorkflowCheck>;

/** Memory and ComfyUI start-up settings a pod reported at its last full check. */
export const PodMemory = z.object({
  vram_total_gb: z.number().nullable(),
  ram_total_gb: z.number().nullable(),
  /** ComfyUI's command-line flags (from /system_stats). */
  flags: z.array(z.string()),
  /** Settings that make models reload between jobs, and what to change. */
  warnings: z.array(z.string()),
});
export type PodMemory = z.infer<typeof PodMemory>;

export const Pod = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  auth: PodAuth,
  username: z.string(),
  /** Name of the .env variable that holds the password or token. The value is never returned. */
  password_env: z.string(),
  password_set: z.boolean(),
  max_concurrent: z.number().int(),
  hourly_rate: z.number().nullable(),
  state: PodState,
  last_error: z.string().nullable(),
  last_checked_at: z.string().nullable(),
  gpu: z.string().nullable(),
  /** Jobs on this pod right now. */
  active_jobs: z.number().int(),
  /** Result of the last workflow check (POST /pods/:id/check). */
  checks: z.array(WorkflowCheck).nullable(),
  /** From the last full check: memory and settings that keep models loaded, or not. */
  memory: PodMemory.nullable(),
  /** Pictures and voices already uploaded to this pod (sent once, then reused). */
  files_cached: z.number().int(),
  /** When the pod stopped answering; null while it answers. */
  down_since: z.string().nullable(),
  created_at: z.string(),
});
export type Pod = z.infer<typeof Pod>;

const EnvName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Use the variable name from .env, like POD_1_PASSWORD');

export const CreatePodBody = z.object({
  name: z.string().trim().min(1).max(100),
  url: z.url({ protocol: /^https?$/ }),
  auth: PodAuth.default('basic'),
  username: z.string().max(200).default(''),
  password_env: z.union([EnvName, z.literal('')]).default(''),
  max_concurrent: z.number().int().min(1).max(16).default(1),
  hourly_rate: z.number().nonnegative().nullable().default(null),
});
export type CreatePodBody = z.input<typeof CreatePodBody>;

/** Only the fields sent change (no defaults here, unlike CreatePodBody). */
export const PatchPodBody = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  url: z.url({ protocol: /^https?$/ }).optional(),
  auth: PodAuth.optional(),
  username: z.string().max(200).optional(),
  password_env: z.union([EnvName, z.literal('')]).optional(),
  max_concurrent: z.number().int().min(1).max(16).optional(),
  hourly_rate: z.number().nonnegative().nullable().optional(),
});
export type PatchPodBody = z.input<typeof PatchPodBody>;

// ---------- Workflows ----------

/**
 * What a workflow is for. `shot_action` renders the shots marked as action; its default can be any
 * shot video workflow, such as one that loads an action LoRA. `character_views` turns an accepted character picture into the
 * reference sheets H3 needs (a full-body turnaround, a 3-angle head close-up sheet, an
 * extreme close-up of the face and a full sheet with every side and the face), one job per view: each job runs only that view's pass. `scene_views` and `prop_views` make one view per
 * run from the accepted picture, so the views keep its look.
 * `storyboard` draws one panel of a shot's storyboard from the shot's Picture refs.
 * `music` makes a music track from a style description and optional lyrics.
 */
export const WorkflowPurpose = z.enum([
  'shot_video',
  'shot_action',
  'character',
  'character_views',
  'scene',
  'scene_views',
  'prop',
  'prop_views',
  'storyboard',
  'music',
]);
export type WorkflowPurpose = z.infer<typeof WorkflowPurpose>;

export const WorkflowKind = z.enum(['video', 'image', 'audio']);
export type WorkflowKind = z.infer<typeof WorkflowKind>;

/** Workflows that render a shot, whatever its style. */
export const isShotPurpose = (p: string) => p === 'shot_video' || p === 'shot_action';

/** Whether a workflow made for `made` can be the default for `purpose`. */
export const servesPurpose = (made: string, purpose: string) =>
  made === purpose || (purpose === 'shot_action' && made === 'shot_video');

export const purposeKind = (p: WorkflowPurpose): WorkflowKind =>
  isShotPurpose(p) ? 'video' : p === 'music' ? 'audio' : 'image';

const Port = z.object({ node_id: z.string(), input: z.string() });

/**
 * A picture slot. When a job has no picture for it, `remove` takes the loader out of the graph
 * (fine when what it feeds is optional); `blank` sends a 1×1 placeholder instead, for graphs
 * that switch on whether a real picture came in.
 */
const PicturePort = Port.extend({
  when_empty: z.enum(['remove', 'blank']).default('remove'),
});

/** A save node whose files are kept under a name (a workflow that makes several pictures). */
const NamedOutput = z.object({
  node_id: z.string(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[a-z0-9_]+$/, 'Use lower-case letters, digits and _'),
});

/** Where each studio input goes in a workflow's graph. */
export const WorkflowMapping = z.object({
  prompt: z.array(Port).default([]),
  size: z
    .array(
      z.object({
        node_id: z.string(),
        width_input: z.string().default('width'),
        height_input: z.string().default('height'),
      }),
    )
    .default([]),
  frames: z.array(Port).default([]),
  /** Audio workflows: where the length in seconds goes. */
  duration: z.array(Port).default([]),
  /** Music workflows: where the lyrics go (empty lyrics make an instrumental). */
  lyrics: z.array(Port).default([]),
  /** frames = round(duration × fps ÷ multiple) × multiple + offset */
  fps: z.number().positive().default(24),
  frame_multiple: z.number().int().positive().default(1),
  frame_offset: z.number().int().default(0),
  seed: z.array(Port).default([]),
  /** Ordered picture slots (image loaders). Slots a job doesn't fill are removed or blanked. */
  pictures: z.array(PicturePort).default([]),
  audios: z.array(Port).default([]),
  /** Image workflows: how many looks per run. */
  batch: z.array(Port).default([]),
  output_node_id: z.string().nullable().default(null),
  /** Several named outputs, for workflows that save more than one picture. */
  outputs: z.array(NamedOutput).default([]),
});
export type WorkflowMapping = z.infer<typeof WorkflowMapping>;

export const WorkflowNode = z.object({
  id: z.string(),
  title: z.string(),
  class_type: z.string(),
  /** Inputs with literal values (links are left out). */
  literals: z.record(z.string(), z.unknown()),
});

export const WorkflowAnalysis = z.object({
  nodes: z.array(WorkflowNode),
  class_types: z.array(z.string()),
  outputs: z.array(z.object({ node_id: z.string(), title: z.string() })),
  image_loaders: z.array(z.object({ node_id: z.string(), title: z.string() })),
  audio_loaders: z.array(z.object({ node_id: z.string(), title: z.string() })),
});
export type WorkflowAnalysis = z.infer<typeof WorkflowAnalysis>;

export const WorkflowSource = z.enum(['builtin', 'custom']);

export const Workflow = z.object({
  id: z.string(),
  family: z.string(),
  version: z.number().int(),
  name: z.string(),
  purpose: WorkflowPurpose,
  kind: WorkflowKind,
  source: WorkflowSource,
  filename: z.string(),
  from_family: z.string().nullable(),
  /** The version of its workflow used from now on. */
  live: z.boolean(),
  /** Built-in, or a test or shot render with this version has come back. */
  tested: z.boolean(),
  mapping: WorkflowMapping,
  /** Why the mapping can't be used yet; empty when it is ready. */
  mapping_problems: z.array(z.string()),
  node_count: z.number().int(),
  created_at: z.string(),
});
export type Workflow = z.infer<typeof Workflow>;

export const WorkflowDetail = Workflow.extend({
  analysis: WorkflowAnalysis,
  graph: z.record(z.string(), z.unknown()),
});
export type WorkflowDetail = z.infer<typeof WorkflowDetail>;

/** One workflow and all its versions, newest first. */
export const WorkflowFamily = z.object({
  family: z.string(),
  name: z.string(),
  purpose: WorkflowPurpose,
  source: WorkflowSource,
  from_family: z.string().nullable(),
  latest: Workflow,
  /** The version in use. */
  live: Workflow,
  versions: z.array(
    z.object({
      id: z.string(),
      version: z.number().int(),
      live: z.boolean(),
      tested: z.boolean(),
      created_at: z.string(),
    }),
  ),
  /** Scopes where a version of this family is the default: 'global' or project ids. */
  default_for: z.array(z.object({ scope: z.string(), workflow_id: z.string() })),
});
export type WorkflowFamily = z.infer<typeof WorkflowFamily>;

export const CreateWorkflowBody = z.object({
  name: z.string().trim().min(1).max(200),
  purpose: WorkflowPurpose,
  /** The API-format graph from ComfyUI's "Export (API)". */
  graph: z.record(z.string(), z.unknown()),
  filename: z.string().max(300).default('workflow.json'),
  /** Add as a new version of this custom workflow instead of a new one. */
  family: z.string().optional(),
});
export type CreateWorkflowBody = z.input<typeof CreateWorkflowBody>;

export const DuplicateWorkflowBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
});

export const WorkflowDefaults = z.record(WorkflowPurpose, z.string().nullable());
export type WorkflowDefaults = z.infer<typeof WorkflowDefaults>;

export const ProjectWorkflowDefaults = z.object({
  /** The project's own choices (null = use the global default). */
  project: WorkflowDefaults,
  /** What each purpose resolves to for this project. */
  effective: WorkflowDefaults,
});
export type ProjectWorkflowDefaults = z.infer<typeof ProjectWorkflowDefaults>;

export const SetWorkflowDefaultBody = z.object({
  purpose: WorkflowPurpose,
  workflow_id: z.string().nullable(),
});

// ---------- Jobs ----------

export const JobKind = z.enum([
  'shot_video',
  'test',
  'asset_look',
  'asset_view',
  'storyboard',
  'music',
]);
export const JobStatus = z.enum([
  /** In a batch that hasn't been sent yet. */
  'staged',
  /**
   * An asset build's next step, lined up before you approve the look it needs. Never goes to a
   * pod; approving the look moves it to queued.
   */
  'held',
  'queued',
  'uploading',
  'running',
  'downloading',
  'succeeded',
  'failed',
  'canceled',
  /** Its pod went away after it began rendering. Waits for you: move it or discard it. */
  'lost',
]);
export type JobStatus = z.infer<typeof JobStatus>;
/** Not finished yet (a lost job still needs a decision). */
export const ACTIVE_JOB_STATUSES: JobStatus[] = [
  'queued',
  'uploading',
  'running',
  'downloading',
  'lost',
];
/** Holding a place on a pod. */
export const ON_POD_STATUSES: JobStatus[] = ['uploading', 'running', 'downloading'];

export const JobOutput = z.object({
  /** The mapping's output name, when the workflow names its outputs. */
  name: z.string().nullable(),
  sha256: z.string(),
  filename: z.string(),
  mime: z.string(),
  bytes: z.number().int(),
  url: z.string(),
});
export type JobOutput = z.infer<typeof JobOutput>;

/** What a job is for, as the Queue filters it. `picture` is an asset picture whose build is gone. */
export const JobType = z.enum(['shot', 'character', 'scene', 'prop', 'music', 'test', 'picture']);
export type JobType = z.infer<typeof JobType>;

/** A black bar along one side of a clip. */
export const ClipBar = z.object({
  side: z.enum(['left', 'right', 'top', 'bottom']),
  /** Share of the frame's width or height it covers. */
  percent: z.number().int(),
});
export type ClipBar = z.infer<typeof ClipBar>;

/** What the studio saw when it checked a finished clip. A guide only: it never blocks a take. */
export const ClipCheck = z.object({
  /** Seconds into the clip where the picture cuts to another shot. */
  cuts: z.array(z.number()),
  bars: z.array(ClipBar),
  /** Whether the frames it shares with the takes beside it still match them. null: not compared. */
  joins: z.object({ after: z.boolean().nullable(), before: z.boolean().nullable() }).optional(),
  /** Why the clip couldn't be checked, or null. */
  error: z.string().nullable(),
});
export type ClipCheck = z.infer<typeof ClipCheck>;

export const Job = z.object({
  id: z.string(),
  kind: JobKind,
  project_id: z.string().nullable(),
  shot_id: z.string().nullable(),
  shot_code: z.string().nullable(),
  workflow_id: z.string(),
  workflow_name: z.string(),
  workflow_version: z.number().int(),
  pod_id: z.string().nullable(),
  pod_name: z.string().nullable(),
  status: JobStatus,
  seed: z.number().int(),
  width: z.number().int(),
  height: z.number().int(),
  frames: z.number().int().nullable(),
  prompt: z.string(),
  error: z.string().nullable(),
  outputs: z.array(JobOutput),
  note: z.string(),
  /** Wall time on the pod, from upload to finished download. */
  gpu_seconds: z.number().nullable(),
  /** gpu_seconds × the pod's hourly rate, when it has one. */
  cost: z.number().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  /** When the pod began rendering it; a job lost after this won't restart by itself. */
  render_started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  /** Times it went back in the queue because its pod went away. */
  attempts: z.number().int(),
  /**
   * The pod's previous job used other model files, so this job loaded (or reloaded) its models
   * before rendering. Those runs are the slow ones on a pod whose model files sit on a
   * network volume.
   */
  models_switched: z.boolean(),
  /** Only this pod may take it (after a move). */
  pinned_pod_id: z.string().nullable(),
  batch_id: z.string().nullable(),
  /** What the job makes, for people: "S03, The bridge", "Character look: Mira". */
  label: z.string(),
  /** Shot, test, or the kind of asset a Build an asset picture is for. */
  type: JobType,
  /** The Build an asset session that asked for it, for asset pictures. */
  build_id: z.string().nullable(),
  /** Why a queued job hasn't gone to a pod yet; null when it isn't queued. */
  waiting_reason: z.string().nullable(),
  /** What the clip check found, for shot clips; null until it has run. */
  clip_check: ClipCheck.nullable(),
  /** Its take data is saved, so other shots can be joined to it. */
  has_data: z.boolean(),
  /** The takes it was built onto; null for a shot that stands alone. */
  joins: JobJoins.nullable(),
  /** Rendered with the faster attention; null until it has gone to a pod. */
  fast: z.boolean().nullish(),
  /** Only these frames (counted from 0) were made again, from this take. */
  part: z.object({ job_id: z.string(), first: z.number().int(), last: z.number().int() }).nullish(),
});
export type Job = z.infer<typeof Job>;

/** One studio value and the workflow input it was written into. */
export const JobPlacement = z.object({
  /** What the studio wrote: Prompt, Seed, Width, Picture 2 and so on. */
  what: z.string(),
  node_id: z.string(),
  node_title: z.string(),
  input: z.string(),
  /** The value written, or null when the slot's node was taken out (nothing to fill it). */
  value: z.unknown(),
  /** For an empty picture or audio slot: its node was removed, or the blank picture went in. */
  empty: z.enum(['removed', 'blank']).nullable(),
});
export type JobPlacement = z.infer<typeof JobPlacement>;

/** A file the job sends to the pod, in slot order. */
export const JobSentFile = z.object({
  slot: z.number().int(),
  sha256: z.string(),
  filename: z.string(),
  mime: z.string(),
  url: z.string(),
  /** Its name on the pod, when it went there (or the name it will get). */
  pod_filename: z.string().nullable(),
  /** The workflow's loader it fills; null when the workflow has fewer slots than files. */
  node_title: z.string().nullable(),
});
export type JobSentFile = z.infer<typeof JobSentFile>;

/** Everything a job sends to its pod, for checking a prompt or a render. */
export const JobDetails = z.object({
  job: Job,
  /** The ComfyUI prompt id the pod gave it, once it was sent. */
  comfy_prompt_id: z.string().nullable(),
  pictures: z.array(JobSentFile),
  audios: z.array(JobSentFile),
  /** The blockout video it follows. */
  guide: JobSentFile.nullish(),
  /** Data of the takes it joins: which end each one holds, and its name on the pod. */
  takes: z.array(
    z.object({ end: z.enum(['start', 'end', 'look', 'part']), pod_filename: z.string() }),
  ),
  /** Music jobs: the track name, lyrics and length. */
  music: z.object({ name: z.string(), lyrics: z.string(), duration_s: z.number() }).nullable(),
  /** Only these named outputs of the workflow are kept. */
  only: z.array(z.string()).nullable(),
  placements: z.array(JobPlacement),
  /** The ComfyUI workflow (API format) with the studio's values in it. */
  graph: z.record(z.string(), z.unknown()),
  /**
   * sent: exactly what went to the pod. rebuilt: made again from the job's saved values, because
   * the job hasn't gone out yet or went out before the studio kept copies.
   */
  graph_source: z.enum(['sent', 'rebuilt']),
});
export type JobDetails = z.infer<typeof JobDetails>;

/** The Queue's filters: which statuses each one covers. */
export const JobGroup = z.enum(['held', 'waiting', 'sending', 'done', 'failed']);
export type JobGroup = z.infer<typeof JobGroup>;
export const JOB_GROUP_STATUSES: Record<JobGroup, JobStatus[]> = {
  held: ['held'],
  waiting: ['queued'],
  sending: ['uploading', 'running', 'downloading'],
  done: ['succeeded'],
  failed: ['failed', 'lost'],
};

/** How many jobs each Queue filter holds. */
export const QueueCounts = z.object({
  /** Build steps on hold until you approve a look. */
  held: z.number().int(),
  waiting: z.number().int(),
  sending: z.number().int(),
  done: z.number().int(),
  failed: z.number().int(),
  /** Lost renders, which also count in failed and wait for you to move or discard them. */
  lost: z.number().int(),
});
export type QueueCounts = z.infer<typeof QueueCounts>;

/**
 * Jobs that haven't reached a pod yet, grouped by the models their workflows load, so a pod
 * set up with one group's models can work through that group in one go.
 */
export const QueueGroup = z.object({
  /** The model files every job in the group needs (sorted); empty when none are named. */
  models: z.array(z.string()),
  workflows: z.array(z.object({ id: z.string(), name: z.string(), version: z.number().int() })),
  /** Waiting for a pod. */
  queued: z.number().int(),
  /** In a batch that hasn't been sent. */
  staged: z.number().int(),
  oldest_at: z.string(),
  /** Each pod, and whether it has what the group needs (null: not checked yet). */
  pods: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      state: PodState,
      fits: z.boolean().nullable(),
      missing: z.array(z.string()),
    }),
  ),
});
export type QueueGroup = z.infer<typeof QueueGroup>;

/** Render somewhere else: on the pod named, or on any pod but the current one. */
export const MoveJobBody = z.object({ pod_id: z.string().nullable().default(null) });
export type MoveJobBody = z.input<typeof MoveJobBody>;

export const Size = z.object({
  width: z.number().int().min(64).max(4096),
  height: z.number().int().min(64).max(4096),
});

export const SubmitShotBody = z.object({
  seed: z
    .number()
    .int()
    .min(0)
    .max(2 ** 48)
    .optional(),
  size: Size.optional(),
  /** Defaults to the project's (or global) default for the shot's style. */
  workflow_id: z.string().optional(),
  /** Use the faster H3 attention; left out, the setting decides. */
  fast: z.boolean().optional(),
});
export type SubmitShotBody = z.input<typeof SubmitShotBody>;

export const TestWorkflowBody = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  size: Size.optional(),
  duration_s: z.number().positive().max(120).default(2),
  seed: z
    .number()
    .int()
    .min(0)
    .max(2 ** 48)
    .optional(),
});
export type TestWorkflowBody = z.input<typeof TestWorkflowBody>;

/** Make music with the music workflow; each finished track lands in the Library. */
export const MakeMusicBody = z.object({
  name: z.string().trim().min(1).max(200),
  /** Genre, mood, instruments, tempo: what the track sounds like. */
  style: z.string().trim().min(1).max(4000),
  /** Song lyrics with [Verse] / [Chorus] tags; empty makes an instrumental. */
  lyrics: z.string().max(10_000).default(''),
  duration_s: z.number().int().min(5).max(240).default(30),
  /** Takes to make, each with its own seed. */
  count: z.number().int().min(1).max(4).default(1),
  /** Also bring each track into this project. */
  project_id: z.string().optional(),
  /** Use this workflow instead of the project's or global music default. */
  workflow_id: z.string().optional(),
});
export type MakeMusicBody = z.input<typeof MakeMusicBody>;

export const PatchJobBody = z.object({ note: z.string().max(2000) });

/**
 * Render sizes offered for each frame shape; the first is the default. H3 wants both sides in
 * multiples of 32, and its native 16:9 canvas is 1344×768 (a bigger canvas costs render time
 * without adding detail, per ComfyUI's H3 guide).
 */
export const SIZE_PRESETS: Record<FrameShape, { width: number; height: number; label: string }[]> =
  {
    '16:9': [
      { width: 1344, height: 768, label: 'H3 native' },
      { width: 1920, height: 1088, label: '1080p' },
      { width: 832, height: 480, label: '480p draft' },
    ],
    '9:16': [
      { width: 768, height: 1344, label: 'H3 native' },
      { width: 1088, height: 1920, label: '1080p' },
      { width: 480, height: 832, label: '480p draft' },
    ],
    '1:1': [
      { width: 960, height: 960, label: '960' },
      { width: 1440, height: 1440, label: '1440' },
      { width: 640, height: 640, label: '640 draft' },
    ],
    '2.39:1': [
      { width: 1536, height: 640, label: '640p' },
      { width: 1920, height: 800, label: '800p' },
      { width: 1056, height: 448, label: '448p draft' },
    ],
  };

/** The film's exported size for each frame shape: a standard video size. */
export const EXPORT_SIZES: Record<FrameShape, { width: number; height: number }> = {
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 720, height: 1280 },
  '1:1': { width: 960, height: 960 },
  '2.39:1': { width: 1536, height: 640 },
};

/** True when both sides are multiples of 32, as H3 expects. */
export const fitsH3 = (size: { width: number; height: number }) =>
  size.width % 32 === 0 && size.height % 32 === 0;
