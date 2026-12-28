import { z } from 'zod';
import { Job, Size } from './render.js';

// ---------- Preflight ----------

export const PreflightProblem = z.object({
  code: z.string(),
  message: z.string(),
  /** The prompt section it was found in, for prompt guide checks. */
  section: z.string().optional(),
  /** The words it points at, shortened. */
  excerpt: z.string().optional(),
});
export type PreflightProblem = z.infer<typeof PreflightProblem>;

/** Can this shot render? Problems stop it; warnings don't. */
export const Preflight = z.object({
  shot_id: z.string(),
  code: z.string(),
  ok: z.boolean(),
  problems: z.array(PreflightProblem),
  warnings: z.array(PreflightProblem),
});
export type Preflight = z.infer<typeof Preflight>;

/** Where a shot stands on the way to a render, for a scene directed in the chat. */
export const ShotReady = z.object({
  shot_id: z.string(),
  code: z.string(),
  title: z.string(),
  /**
   * fix: a check stops it. accept: a suggestion waits for the filmmaker. ready: can be staged.
   * staged: in a batch or rendering. rendered: has a take already.
   */
  state: z.enum(['fix', 'accept', 'ready', 'staged', 'rendered']),
  /** The Director's suggestions that wait for a yes or no. */
  suggestions: z.array(z.string()),
  problems: z.array(PreflightProblem),
  warnings: z.array(PreflightProblem),
});
export type ShotReady = z.infer<typeof ShotReady>;

// ---------- Batches ----------

export const BatchState = z.enum(['draft', 'running', 'stopped', 'done']);
export type BatchState = z.infer<typeof BatchState>;

export const BatchCounts = z.object({
  staged: z.number().int(),
  waiting: z.number().int(),
  rendering: z.number().int(),
  done: z.number().int(),
  failed: z.number().int(),
  lost: z.number().int(),
  canceled: z.number().int(),
});
export type BatchCounts = z.infer<typeof BatchCounts>;

export const Batch = z.object({
  id: z.string(),
  project_id: z.string(),
  /** Batch 1, 2, 3 within the project. */
  number: z.number().int(),
  state: BatchState,
  counts: BatchCounts,
  jobs: z.array(Job),
  created_at: z.string(),
  sent_at: z.string().nullable(),
});
export type Batch = z.infer<typeof Batch>;

/** The batch being put together, and the last one sent. */
export const ProjectBatches = z.object({
  draft: Batch.nullable(),
  current: Batch.nullable(),
});
export type ProjectBatches = z.infer<typeof ProjectBatches>;

export const StageBody = z.object({
  /** Shots to stage, in order. Omit to stage every shot that passes preflight. */
  shot_ids: z.array(z.string()).max(2000).optional(),
  workflow_id: z.string().optional(),
  size: Size.optional(),
});
export type StageBody = z.input<typeof StageBody>;

export const StageResult = z.object({
  batch: Batch,
  /** Shots left out, with why. */
  skipped: z.array(Preflight),
});
export type StageResult = z.infer<typeof StageResult>;

export const RedoBody = z.object({
  /** Keep the take's seed instead of drawing a new one. */
  same_seed: z.boolean().default(false),
  size: Size.optional(),
});
export type RedoBody = z.input<typeof RedoBody>;

/** Makes some frames of a take again, and keeps the rest and the sound. */
export const RedoPartBody = z.object({
  /** First and last frame to make again, counted from 0. */
  first: z.number().int().min(0),
  last: z.number().int().min(0),
  /** The words to send; the take's own when left out. */
  prompt: z.string().trim().min(1).max(7000).optional(),
});
export type RedoPartBody = z.input<typeof RedoPartBody>;

export const CutBody = z.object({ job_id: z.string().nullable() });

// ---------- Costs ----------

export const Tokens = z.object({
  input: z.number().int(),
  output: z.number().int(),
  cache_read: z.number().int(),
  cache_write: z.number().int(),
  /** Everything counted together. */
  total: z.number().int(),
});
export type Tokens = z.infer<typeof Tokens>;

export const CostRow = z.object({
  shot_id: z.string(),
  code: z.string(),
  title: z.string(),
  takes: z.number().int(),
  failed: z.number().int(),
  gpu_seconds: z.number(),
  /** null when no pod that rendered it has an hourly rate. */
  dollars: z.number().nullable(),
  tokens: Tokens,
  last: z
    .object({
      job_id: z.string(),
      status: z.string(),
      pod_name: z.string().nullable(),
      seed: z.number().int(),
      workflow_version: z.number().int(),
    })
    .nullable(),
});
export type CostRow = z.infer<typeof CostRow>;

export const Costs = z.object({
  rows: z.array(CostRow),
  /** Director work not tied to one shot (story analysis, chat about the whole film). */
  other_tokens: Tokens,
  total: z.object({
    takes: z.number().int(),
    gpu_seconds: z.number(),
    dollars: z.number().nullable(),
    tokens: Tokens,
  }),
});
export type Costs = z.infer<typeof Costs>;

// ---------- Live events (GET /events) ----------

export const StudioEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('job'),
    id: z.string(),
    status: z.string(),
    project_id: z.string().nullable(),
    shot_id: z.string().nullable(),
    pod_id: z.string().nullable(),
  }),
  z.object({ type: z.literal('pod'), id: z.string(), state: z.string() }),
  z.object({ type: z.literal('batch'), id: z.string(), project_id: z.string(), state: z.string() }),
  z.object({ type: z.literal('project'), id: z.string() }),
  z.object({
    type: z.literal('problem'),
    id: z.string(),
    kind: z.string(),
    message: z.string(),
    project_id: z.string().nullable(),
    shot_code: z.string().nullable(),
  }),
]);
export type StudioEvent = z.infer<typeof StudioEvent>;
