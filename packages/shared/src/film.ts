import { z } from 'zod';
import { FILM_FPS } from './fps.js';
import { FrameShape } from './models.js';

/** The shortest a trimmed clip may be, in seconds. */
export const MIN_CLIP_S = 0.25;

/** Seconds on the nearest whole frame. */
export const onFrame = (s: number) => Math.round(s * FILM_FPS) / FILM_FPS;

export const Trim = z.object({
  /** Seconds left out at the start and at the end of the clip. */
  trim_start_s: z.number().min(0).max(600),
  trim_end_s: z.number().min(0).max(600),
});
export type Trim = z.infer<typeof Trim>;

/** The clip a shot plays in the film. */
export const ClipUpscale = z.object({
  /**
   * `full`: it fills full HD, upscaled or as rendered. `busy`: under way. `can`: Upscale the film
   * makes it. `cannot`: `note` says why.
   */
  state: z.enum(['full', 'busy', 'can', 'cannot']),
  /** Why it can't be upscaled, or why the last try failed. */
  note: z.string().nullable(),
});
export type ClipUpscale = z.infer<typeof ClipUpscale>;

export const FilmClip = Trim.extend({
  job_id: z.string(),
  url: z.string(),
  /** Plays the take's upscaled copy. */
  upscaled: z.boolean().optional(),
  /** Where it stands on the way to full HD. */
  upscale: ClipUpscale.optional(),
  /** Marked "Use in the cut". When false it is only the newest take. */
  chosen: z.boolean(),
  /** The whole clip's length, before trimming. */
  clip_s: z.number(),
  /** The trims as you set them. A joined end is trimmed to the join instead. */
  own_trim: Trim,
  /** Seconds its sound skips at a join so it runs on unbroken; exports ease it back to nothing. */
  sound_shift_s: z.number(),
  /** What the start and end meet: one take with the neighbour, or a join that no longer fits. */
  join_start: z.enum(['joined', 'stale']).nullable(),
  join_end: z.enum(['joined', 'stale']).nullable(),
});
export type FilmClip = z.infer<typeof FilmClip>;

export const FilmShot = z.object({
  shot_id: z.string(),
  code: z.string(),
  title: z.string(),
  description: z.string(),
  takes: z.number().int(),
  /** null plays as a title card for the shot's planned length. */
  clip: FilmClip.nullable(),
  /** How long it plays: the trimmed clip, or the planned length. */
  length_s: z.number(),
});
export type FilmShot = z.infer<typeof FilmShot>;

export const TakeReason = z.enum(['deformed', 'framing', 'look', 'cut', 'sound', 'other']);
export type TakeReason = z.infer<typeof TakeReason>;
export const TAKE_REASONS: Record<TakeReason, string> = {
  deformed: 'Deformed',
  framing: 'Wrong framing',
  look: 'Wrong look',
  cut: 'Unwanted cut',
  sound: 'Bad sound',
  other: 'Other',
};

/** Every take ever finished for the project, deleted ones included. */
export const TakeRecord = z.object({
  takes: z.number().int(),
  deleted: z.number().int(),
  /** Shots with a take chosen for the cut. */
  shots_chosen: z.number().int(),
  /** All takes made ÷ shots chosen; null until a shot is chosen. */
  per_chosen_shot: z.number().nullable(),
  gpu_seconds: z.number(),
  /** Why takes were deleted, for the ones that say. */
  reasons: z.array(z.object({ reason: TakeReason, takes: z.number().int() })),
});
export type TakeRecord = z.infer<typeof TakeRecord>;

export const Film = z.object({
  project_id: z.string(),
  frame_shape: FrameShape,
  shots: z.array(FilmShot),
  length_s: z.number(),
  record: TakeRecord,
});
export type Film = z.infer<typeof Film>;

export const ExportStatus = z.enum(['queued', 'running', 'done', 'failed']);
export type ExportStatus = z.infer<typeof ExportStatus>;

export const ExportBody = z.object({
  /** Full HD. Left out: when the film has an upscaled take. */
  hd: z.boolean().optional(),
});
export type ExportBody = z.input<typeof ExportBody>;

/** The film saved as one MP4, as it was when the export was asked for. */
export const FilmExport = z.object({
  id: z.string(),
  project_id: z.string(),
  /** The file's name in the exports folder. */
  name: z.string(),
  status: ExportStatus,
  /** 0 to 1. */
  progress: z.number(),
  length_s: z.number(),
  shots: z.number().int(),
  /** Shots that are title cards in it. */
  cards: z.number().int(),
  /** Made in full HD (HD_SIZES) instead of the usual size. */
  hd: z.boolean().optional(),
  bytes: z.number().int().nullable(),
  error: z.string().nullable(),
  created_at: z.string(),
  /** null until it is done, or if the file is no longer in the folder. */
  url: z.string().nullable(),
});
export type FilmExport = z.infer<typeof FilmExport>;
