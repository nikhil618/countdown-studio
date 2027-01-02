import type {
  Attachment,
  StoryboardChat,
  Blockout,
  BlockoutScene,
  BlockoutStatus,
  BuildRef,
  ClipCheck,
  ExportSize,
  ExportStatus,
  FlashMethod,
  FrameShape,
  HoldNeed,
  ImportDraft,
  ProjectPattern,
  SceneCard,
  ShotCard,
  ShotStaging,
  ShotStyle,
  SubmitShotBody,
  TakeReason,
} from '@studio/shared';
import {
  sqliteTable,
  text,
  integer,
  real,
  primaryKey,
  index,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import type { CardFit } from '../store/cardfit.js';

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  story: text('story').notNull().default(''),
  direction: text('direction').notNull().default(''),
  frameShape: text('frame_shape').notNull().default('16:9'),
  /** How the story is broken up: into clips with cuts inside, or single takes. */
  pattern: text('pattern').notNull().default('takes').$type<ProjectPattern>(),
  revision: integer('revision').notNull().default(1),
  /** When it was put away; null for a project in use. */
  archivedAt: text('archived_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** One card per scene; a scene is the shots that share a part. */
export const sceneCards = sqliteTable(
  'scene_cards',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    part: text('part').notNull(),
    card: text('card', { mode: 'json' }).notNull().$type<SceneCard>(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.part] })],
);

export type SavedJoin = { prev: string; kind: 'continues' | 'led_into'; prompted: boolean };
export type TakeFile = { sha256: string; filename: string; mime: string };
export type TakeRef = { job_id: string; shot_id: string };
/** `clip`: the take has no saved data, so `file` is its video. */
export type HeldTake = TakeRef & { file: TakeFile; clip?: true };
/** `drop`: frames left off the take's end first. `sound`: frames its sound runs on for. */
export type StartTake = HeldTake & { drop: number; sound: number };
/** `skip`: frames left off the take's start first. */
export type EndTake = HeldTake & { skip: number };

export const shots = sqliteTable(
  'shots',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    part: text('part').notNull().default(''),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    durationS: real('duration_s').notNull().default(5),
    style: text('style').notNull().default('take').$type<ShotStyle>(),
    status: text('status').notNull().default('draft'),
    promptSections: text('prompt_sections', { mode: 'json' }).$type<Record<
      string,
      string
    > | null>(),
    /** Where the action and camera are, and which place pictures show what the camera sees. */
    staging: text('staging', { mode: 'json' }).$type<ShotStaging | null>(),
    card: text('card', { mode: 'json' }).$type<ShotCard | null>(),
    /** Stands for the cards as they were when the prompt was saved. */
    promptCards: text('prompt_cards'),
    /** The joins and neighbours the shot card was written for; null when it isn't known. */
    cardFit: text('card_fit', { mode: 'json' }).$type<CardFit | null>(),
    revision: integer('revision').notNull().default(1),
    /** The take used in the cut (a job id; the database clears it if the job goes). */
    cutJobId: text('cut_job_id'),
    /**
     * How it joins the shot before it. Only counts while `prev` is still the shot before.
     * `prompted`: the joined shot's prompt was written with the join in mind.
     */
    join: text('join_prev', { mode: 'json' }).$type<SavedJoin | null>(),
    /** Its joined renders are pulled toward the look of the first take in their chain. */
    holdLook: integer('hold_look', { mode: 'boolean' }).notNull().default(false),
    /** The blockout its renders follow, and the prompt it had when that was chosen. */
    guide: text('guide', { mode: 'json' }).$type<{ blockout_id: string; prompt: string } | null>(),
    /** The merged storyboard its prompt and renders follow, and whether it is sent to H3. */
    storyboard: text('storyboard', { mode: 'json' }).$type<{
      id: string;
      send: boolean;
    } | null>(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('shots_project').on(t.projectId, t.position)],
);

export type BlockoutInfo = Pick<Blockout, 'summary' | 'camera' | 'cast' | 'notes'> & {
  /** Missing on blockouts made before there were any. */
  tips?: string[];
  /** What the prompt writer is told about it. */
  brief: string;
};

export type SavedPanel = {
  moment: string;
  caption: string;
  view: string;
  /** Its picture jobs, oldest first. */
  job_ids: string[];
  /** The one the filmmaker chose; null for the newest finished one. */
  picked: string | null;
};

export const storyboards = sqliteTable('storyboards', {
  id: text('id').primaryKey(),
  shotId: text('shot_id')
    .notNull()
    .references(() => shots.id, { onDelete: 'cascade' }),
  number: integer('number').notNull(),
  request: text('request').notNull(),
  panels: text('panels', { mode: 'json' }).notNull().$type<SavedPanel[]>(),
  /** The merged picture, and the panel pictures in it, in order. */
  sheet: text('sheet', { mode: 'json' }).$type<{
    sha256: string;
    panels: (TakeFile & { job_id: string })[];
  } | null>(),
  /** Marks the shot as it was when this was drawn. */
  drawnFor: text('drawn_for').notNull(),
  createdAt: text('created_at').notNull(),
});

/** The chat where a shot's storyboard is planned and drawn. It outlasts each storyboard. */
export const storyboardChats = sqliteTable('storyboard_chats', {
  id: text('id').primaryKey(),
  shotId: text('shot_id')
    .notNull()
    .unique()
    .references(() => shots.id, { onDelete: 'cascade' }),
  /** Anthropic messages, exactly as sent and received. */
  messages: text('messages', { mode: 'json' }).notNull().$type<unknown[]>(),
  /** The chat as shown. */
  log: text('log', { mode: 'json' }).notNull().$type<StoryboardChat['log']>(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const blockouts = sqliteTable('blockouts', {
  id: text('id').primaryKey(),
  shotId: text('shot_id')
    .notNull()
    .references(() => shots.id, { onDelete: 'cascade' }),
  number: integer('number').notNull(),
  request: text('request').notNull(),
  fromNumber: integer('from_number'),
  status: text('status').$type<BlockoutStatus>().notNull(),
  progress: real('progress').notNull().default(0),
  error: text('error'),
  /** Tidied and checked, so it can be drawn as it is. */
  scene: text('scene', { mode: 'json' }).$type<BlockoutScene | null>(),
  info: text('info', { mode: 'json' }).$type<BlockoutInfo | null>(),
  /** The length its scene is timed for. */
  durationS: real('duration_s').notNull(),
  /** Seconds before the scene begins that belong to the take it carries on from. */
  leadS: real('lead_s').notNull().default(0),
  /** How many frames its clips have. */
  frames: integer('frames'),
  frameShape: text('frame_shape').notNull(),
  colorSha: text('color_sha'),
  depthSha: text('depth_sha'),
  createdAt: text('created_at').notNull(),
});

export const blobs = sqliteTable('blobs', {
  sha256: text('sha256').primaryKey(),
  mime: text('mime').notNull(),
  bytes: integer('bytes').notNull(),
  createdAt: text('created_at').notNull(),
});

export const assets = sqliteTable('assets', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  notes: text('notes').notNull().default(''),
  /** A character's voice: another asset, of kind voice. */
  voiceId: text('voice_id').references((): AnySQLiteColumn => assets.id, {
    onDelete: 'set null',
  }),
  /** Free labels; imports that share one can be combined into one asset. */
  tags: text('tags', { mode: 'json' }).notNull().default([]).$type<string[]>(),
  currentVersion: integer('current_version').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * One of an asset's other pictures. `added` was made with Add a view, and `sheet` shows the
 * character from every side. `words` are its own exact words, for shots that use it.
 */
export type AssetPicture = {
  name: string;
  sha256: string;
  words?: string;
  sheet?: boolean;
  added?: boolean;
};

export const assetVersions = sqliteTable(
  'asset_versions',
  {
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    sha256: text('sha256')
      .notNull()
      .references(() => blobs.sha256),
    filename: text('filename').notNull(),
    createdAt: text('created_at').notNull(),
    /** For a place: what its picture shows and from where, as the model saw it. */
    shows: text('shows'),
    /** What the cover shows, such as Full sheet; empty for the look it was made from. */
    cover: text('cover').notNull().default(''),
    /** Exact words used in every prompt with this version. */
    exactWords: text('exact_words').notNull().default(''),
    /** The front figure cut out of a cover that shows several, for a redo to start from. */
    frontSha256: text('front_sha256'),
    /** Its other pictures: a character's full sheet, a place's reverse angle and so on. */
    views: text('views', { mode: 'json' }).notNull().default([]).$type<AssetPicture[]>(),
  },
  (t) => [
    primaryKey({ columns: [t.assetId, t.version] }),
    index('asset_versions_sha').on(t.sha256),
  ],
);

export const projectAssets = sqliteTable(
  'project_assets',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** What the project calls it, first name first; empty when it uses the library's name. */
    names: text('names', { mode: 'json' }).notNull().default([]).$type<string[]>(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.assetId] })],
);

/** What a character wears in a scene, as the library picture its shots use. */
export const sceneLooks = sqliteTable(
  'scene_looks',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    part: text('part').notNull(),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    /** Empty for the usual picture; null while the filmmaker has yet to choose. */
    picture: text('picture'),
    /** What the story has them wear, when their picture doesn't show it. */
    story: text('story').notNull().default(''),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.part, t.assetId] })],
);

export const shotRefs = sqliteTable(
  'shot_refs',
  {
    shotId: text('shot_id')
      .notNull()
      .references(() => shots.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id),
    role: text('role').notNull(),
    /** Which of the asset's other pictures it sends; empty for the usual one. */
    picture: text('picture').notNull().default(''),
  },
  (t) => [primaryKey({ columns: [t.shotId, t.position] }), index('shot_refs_asset').on(t.assetId)],
);

export const idempotency = sqliteTable('idempotency', {
  key: text('key').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  response: text('response', { mode: 'json' }).notNull(),
  createdAt: text('created_at').notNull(),
});

export const pods = sqliteTable('pods', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  auth: text('auth').notNull().default('basic'),
  username: text('username').notNull().default(''),
  passwordEnv: text('password_env').notNull().default(''),
  maxConcurrent: integer('max_concurrent').notNull().default(1),
  hourlyRate: real('hourly_rate'),
  state: text('state').notNull().default('unknown'),
  lastError: text('last_error'),
  lastCheckedAt: text('last_checked_at'),
  gpu: text('gpu'),
  checks: text('checks', { mode: 'json' }).$type<unknown[] | null>(),
  /** Memory and ComfyUI flags from the last full check (PodMemory). */
  memory: text('memory', { mode: 'json' }).$type<unknown | null>(),
  /** When the pod stopped answering (null while it answers). */
  downSince: text('down_since'),
  createdAt: text('created_at').notNull(),
});

/** Files already uploaded to each pod, so a picture is sent once per pod. */
export const podFiles = sqliteTable(
  'pod_files',
  {
    podId: text('pod_id')
      .notNull()
      .references(() => pods.id, { onDelete: 'cascade' }),
    sha256: text('sha256').notNull(),
    name: text('name').notNull(),
    uploadedAt: text('uploaded_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.podId, t.sha256] })],
);

export const workflows = sqliteTable('workflows', {
  id: text('id').primaryKey(),
  family: text('family').notNull(),
  version: integer('version').notNull(),
  name: text('name').notNull(),
  purpose: text('purpose').notNull(),
  source: text('source').notNull(),
  filename: text('filename').notNull(),
  graph: text('graph', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
  mapping: text('mapping', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
  fromFamily: text('from_family'),
  /** The version of its family that is used from now on (one per family). */
  live: integer('live', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
});

export const workflowDefaults = sqliteTable(
  'workflow_defaults',
  {
    scope: text('scope').notNull(),
    purpose: text('purpose').notNull(),
    workflowId: text('workflow_id')
      .notNull()
      .references(() => workflows.id),
  },
  (t) => [primaryKey({ columns: [t.scope, t.purpose] })],
);

export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  shotId: text('shot_id').references(() => shots.id, { onDelete: 'set null' }),
  workflowId: text('workflow_id')
    .notNull()
    .references(() => workflows.id),
  podId: text('pod_id').references(() => pods.id, { onDelete: 'set null' }),
  status: text('status').notNull(),
  seed: integer('seed').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  frames: integer('frames'),
  prompt: text('prompt').notNull(),
  inputs: text('inputs', { mode: 'json' }).notNull().$type<{
    pictures: { sha256: string; filename: string; mime: string }[];
    audios: { sha256: string; filename: string; mime: string }[];
    /** Music jobs: what to call the track, its lyrics and length in seconds. */
    music?: { name: string; lyrics: string; duration_s: number; project_id?: string };
    /** Only these named outputs of the workflow (one view of a character sheet). */
    only?: string[];
    /** Takes the clip starts or ends on. */
    joins?: { after?: StartTake; before?: EndTake; look?: HeldTake };
    /**
     * Takes still being rendered that the clip will start or end on. Each moves to `joins` when it
     * is done; the job doesn't go to a pod before.
     */
    wait?: { after?: TakeRef; before?: TakeRef; look?: boolean };
    /** Sent as part of a joined run: its take goes in the cut if the shot has none there. */
    run?: true;
    /** Makes only these frames of a take again. */
    part?: HeldTake & { first: number; last: number };
    /** Asks for the faster H3 attention. */
    fast?: boolean;
    /** Renders in 8 steps with the speed LoRA. */
    draft?: boolean;
    /**
     * Draws this finished take bigger. `start` and `end`: the bigger copies of the takes it is
     * joined to, whose frames it keeps.
     */
    upscale?: TakeRef & {
      /** The take's saved latent, or its video when FlashVSR does it. */
      file: TakeFile;
      /** Done by FlashVSR this way, from a take of this size. Left out: by H3. */
      flash?: { method: FlashMethod; from: { width: number; height: number } };
      start?: { file: TakeFile; drop: number };
      end?: { file: TakeFile; skip: number };
      /** Those copies while they are still being made. The job doesn't go to a pod before. */
      wait?: { start?: { job_id: string; drop: number }; end?: { job_id: string; skip: number } };
    };
    /** Why a held render waits, and how to render it once it can. */
    hold?: {
      /** Everything the shot loads, in order, until all of it is in the library. */
      needs: HoldNeed[];
      input: Pick<SubmitShotBody, 'size' | 'workflow_id' | 'fast' | 'draft'>;
      /** Also waits for what the project's other held shots need. */
      together?: true;
      /** A person did this, so only a person ends it. */
      manual?: true;
      reason: string;
    };
    /** The blockout video it follows. */
    guide?: TakeFile;
    /** Storyboard jobs: the panel it draws. */
    panel?: {
      shot_id: string;
      number: number;
      /** The panel it is drawn from, still being drawn. The job doesn't go to a pod before. */
      after?: { job_id: string; number: number };
    };
  }>(),
  comfyPromptId: text('comfy_prompt_id'),
  error: text('error'),
  outputs: text('outputs', { mode: 'json' })
    .notNull()
    .$type<
      { sha256: string; filename: string; mime: string; bytes: number; name?: string | null }[]
    >(),
  /** The finished take's latent, which other shots are joined onto. */
  takeData: text('take_data', { mode: 'json' }).$type<TakeFile | null>(),
  note: text('note').notNull().default(''),
  createdAt: text('created_at').notNull(),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
  /** Times the dispatcher put the job back in the queue after a pod went away. */
  attempts: integer('attempts').notNull().default(0),
  /** When the pod began rendering it (seen in the pod's running queue). */
  renderStartedAt: text('render_started_at'),
  /** Only this pod may take the job. */
  pinnedPodId: text('pinned_pod_id').references(() => pods.id, { onDelete: 'set null' }),
  /** Any pod but this one. */
  avoidPodId: text('avoid_pod_id').references(() => pods.id, { onDelete: 'set null' }),
  batchId: text('batch_id').references(() => batches.id, { onDelete: 'set null' }),
  /** The pod's previous job used other model files, so this one loaded its models first. */
  modelsSwitched: integer('models_switched', { mode: 'boolean' }).notNull().default(false),
  /** The ComfyUI workflow exactly as it went to the pod, with the studio's values in it. */
  sentGraph: text('sent_graph', { mode: 'json' }).$type<Record<string, unknown>>(),
  /** Cuts and black bars found in a finished shot clip; null until it has been checked. */
  clipCheck: text('clip_check', { mode: 'json' }).$type<ClipCheck>(),
  /** How long the finished clip is; null until the film has needed it. */
  clipS: real('clip_s'),
  /** Seconds the film leaves out at each end. The file itself never changes. */
  trimStartS: real('trim_start_s').notNull().default(0),
  trimEndS: real('trim_end_s').notNull().default(0),
  /** Upscale jobs: the take it is a bigger copy of. Deleting that take deletes this too. */
  upscaleOf: text('upscale_of').references((): AnySQLiteColumn => jobs.id, { onDelete: 'cascade' }),
});

/**
 * Every finished take, kept after the take, its shot or its project is deleted (no foreign keys).
 * Triggers in the migrations add rows and set deleted_at.
 */
export const takeLog = sqliteTable(
  'take_log',
  {
    jobId: text('job_id').primaryKey(),
    projectId: text('project_id'),
    shotId: text('shot_id'),
    shotTitle: text('shot_title').notNull().default(''),
    madeAt: text('made_at').notNull(),
    gpuSeconds: real('gpu_seconds'),
    /** When it was put in the cut; null again if it was taken out. */
    chosenAt: text('chosen_at'),
    deletedAt: text('deleted_at'),
    reason: text('reason').$type<TakeReason>(),
  },
  (t) => [index('take_log_project').on(t.projectId)],
);

/**
 * A batch of shot renders. draft: staged, not sent. running: sent. stopped: renders already
 * on pods finish, the rest are held until you keep going.
 */
export const batches = sqliteTable('batches', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  /** Batch 1, 2, 3 within the project. */
  number: integer('number').notNull(),
  state: text('state').notNull().default('draft'),
  createdAt: text('created_at').notNull(),
  sentAt: text('sent_at'),
  stoppedAt: text('stopped_at'),
});

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull().$type<unknown>(),
});

export const promptVersions = sqliteTable(
  'prompt_versions',
  {
    purpose: text('purpose').notNull(),
    version: integer('version').notNull(),
    /** 'global' or a project id. */
    scope: text('scope').notNull(),
    text: text('text').notNull(),
    createdAt: text('created_at').notNull(),
    /** Hash of the built-in it was last compared with; null for versions older than this column. */
    builtinHash: text('builtin_hash'),
  },
  (t) => [primaryKey({ columns: [t.purpose, t.version] })],
);

export const promptActive = sqliteTable(
  'prompt_active',
  {
    purpose: text('purpose').notNull(),
    scope: text('scope').notNull(),
    /** 0 = the built-in. */
    version: integer('version').notNull(),
  },
  (t) => [primaryKey({ columns: [t.purpose, t.scope] })],
);

export const llmCalls = sqliteTable('llm_calls', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  purpose: text('purpose').notNull(),
  promptVersion: integer('prompt_version').notNull(),
  model: text('model').notNull(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  shotId: text('shot_id').references(() => shots.id, { onDelete: 'set null' }),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  createdAt: text('created_at').notNull(),
});

export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    turnId: text('turn_id').notNull(),
    /** The shot whose own chat this belongs to; null is the Whole film chat. */
    chatShotId: text('chat_shot_id').references(() => shots.id, { onDelete: 'cascade' }),
    /**
     * user, assistant, note, steps, summary (a compacted stretch of older chat), fresh, system
     * (the instructions the chat started with) or update (what changed in the film since).
     */
    role: text('role').notNull(),
    /** Anthropic content blocks, exactly as sent or received. */
    content: text('content', { mode: 'json' }).notNull().$type<unknown[]>(),
    shotId: text('shot_id').references(() => shots.id, { onDelete: 'set null' }),
    archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('chat_messages_project').on(t.projectId, t.id)],
);

export const proposals = sqliteTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    shotId: text('shot_id')
      .notNull()
      .references(() => shots.id, { onDelete: 'cascade' }),
    turnId: text('turn_id').notNull(),
    kind: text('kind').notNull(),
    reason: text('reason').notNull().default(''),
    before: text('before', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
    after: text('after', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
    baseRevision: integer('base_revision').notNull(),
    status: text('status').notNull().default('pending'),
    reported: integer('reported', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    decidedAt: text('decided_at'),
  },
  (t) => [index('proposals_project').on(t.projectId, t.status)],
);

export const assetBuilds = sqliteTable('asset_builds', {
  id: text('id').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  name: text('name').notNull().default(''),
  exactWords: text('exact_words').notNull().default(''),
  editAssetId: text('edit_asset_id').references(() => assets.id, { onDelete: 'set null' }),
  /** Set when it makes one more picture of that asset, with this name. */
  viewName: text('view_name'),
  /**
   * Pictures the options are made from. `front` is the front figure cut out of a sheet of several;
   * `told` means the chat's model has seen it.
   */
  refs: text('refs', { mode: 'json' })
    .notNull()
    .default([])
    .$type<(BuildRef & { front?: string; told?: boolean })[]>(),
  /** Anthropic messages, exactly as sent and received. */
  messages: text('messages', { mode: 'json' }).notNull().$type<unknown[]>(),
  /** The chat as shown. */
  log: text('log', { mode: 'json' }).notNull().$type<
    {
      you: boolean;
      text: string;
      round?: number;
      attachments?: (Attachment & { url: string })[];
    }[]
  >(),
  rounds: text('rounds', { mode: 'json' })
    .notNull()
    .$type<{ note: string; prompt: string; job_ids: string[]; description?: string }[]>(),
  look: text('look', { mode: 'json' }).$type<{
    job_id: string;
    prompt: string;
    description?: string;
  } | null>(),
  /** `output` names the job output a view shows, when one job makes several views. */
  views: text('views', { mode: 'json' }).notNull().$type<
    {
      name: string;
      job_id: string;
      accepted: boolean;
      output?: string;
      /** A change asked for this view. */
      note?: string;
      /** An extra view's camera words; standard views take theirs from BUILD_VIEWS. */
      ask?: string;
    }[]
  >(),
  /** Make the usual views without being asked for each one. */
  holdViews: integer('hold_views', { mode: 'boolean' }).notNull().default(true),
  /** A new version starts from the edited asset's current picture. */
  editFromCurrent: integer('edit_from_current', { mode: 'boolean' }).notNull().default(true),
  savedAssetId: text('saved_asset_id').references(() => assets.id, { onDelete: 'set null' }),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** Background failures, kept so the app can show them later (no foreign keys: they outlive what they name). */
export const problems = sqliteTable('problems', {
  id: text('id').primaryKey(),
  at: text('at').notNull(),
  kind: text('kind').notNull(),
  message: text('message').notNull(),
  jobId: text('job_id'),
  podId: text('pod_id'),
  projectId: text('project_id'),
  shotId: text('shot_id'),
  seenAt: text('seen_at'),
});

/**
 * Everything that went wrong, grouped into one row per issue per day. Clearing the problems list
 * leaves it alone, so it can be read later to find what needs fixing.
 */
export const issues = sqliteTable(
  'issues',
  {
    day: text('day').notNull(),
    fingerprint: text('fingerprint').notNull(),
    kind: text('kind').notNull(),
    code: text('code'),
    message: text('message').notNull(),
    /** Why it needs no fix (a pod that went away), or null when it might. */
    known: text('known'),
    count: integer('count').notNull().default(1),
    firstAt: text('first_at').notNull(),
    lastAt: text('last_at').notNull(),
    projectId: text('project_id'),
    shotId: text('shot_id'),
    jobId: text('job_id'),
    podId: text('pod_id'),
    detail: text('detail'),
  },
  (t) => [primaryKey({ columns: [t.day, t.fingerprint] }), index('issues_last').on(t.lastAt)],
);

/** What was sent to the model, kept only while debug mode is on in Settings. */
export const llmDebug = sqliteTable('llm_debug', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: text('at').notNull(),
  purpose: text('purpose').notNull(),
  promptVersion: integer('prompt_version').notNull(),
  model: text('model').notNull(),
  projectId: text('project_id'),
  turnId: text('turn_id'),
  buildId: text('build_id'),
  system: text('system').notNull(),
  messages: text('messages', { mode: 'json' }).notNull().$type<unknown[]>(),
  tools: text('tools', { mode: 'json' }).notNull().default([]).$type<string[]>(),
  output: text('output').notNull().default(''),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  error: text('error'),
});

/** Star, tags and archive for a conversation (a build, or the Director's talk about one shot). */
export const conversationMarks = sqliteTable('conversation_marks', {
  key: text('key').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  starred: integer('starred', { mode: 'boolean' }).notNull().default(false),
  tags: text('tags', { mode: 'json' }).notNull().default([]).$type<string[]>(),
  archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
});

/** One shot in an exported film: part of a clip, or a title card. Counted in whole frames. */
export type FilmPiece = {
  code: string;
  title: string;
  description: string;
  sha256: string | null;
  from: number;
  frames: number;
  /** Seconds the sound skips at its start, eased back to nothing by its end. */
  shift?: number;
};

/** Films saved as one MP4 in the exports folder. */
export const exports = sqliteTable(
  'exports',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    frameShape: text('frame_shape').notNull().$type<FrameShape>(),
    pieces: text('pieces', { mode: 'json' }).notNull().$type<FilmPiece[]>(),
    size: text('size').notNull().default('usual').$type<ExportSize>(),
    status: text('status').notNull().default('queued').$type<ExportStatus>(),
    progress: real('progress').notNull().default(0),
    bytes: integer('bytes'),
    error: text('error'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('exports_project').on(t.projectId, t.createdAt)],
);

/** Projects being imported, as the review page shows them. Gone once the project is made. */
export const imports = sqliteTable('imports', {
  id: text('id').primaryKey(),
  draft: text('draft', { mode: 'json' }).notNull().$type<Omit<ImportDraft, 'id' | 'updated_at'>>(),
  updatedAt: text('updated_at').notNull(),
});
