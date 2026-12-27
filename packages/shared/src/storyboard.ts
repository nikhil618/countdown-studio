import { z } from 'zod';
import { Attachment, BuildPicture } from './llm.js';

/**
 * A shot's storyboard: a few moments of its one take, each drawn on its own from the shot's
 * Picture refs. Every panel can be made again; the picks are merged into one picture.
 */
export const MAX_PANELS = 6;
/** Counts that fill the merged picture with no empty place. */
export const PanelCount = z.union([z.literal(4), z.literal(6)]);
export type PanelCount = z.infer<typeof PanelCount>;

export const StoryboardPanel = z.object({
  /** When in the shot it is, like "0 to 2 s". */
  moment: z.string(),
  caption: z.string(),
  /** What the picture shows, as sent to the picture model. */
  view: z.string(),
  /** Every picture made for it, oldest first. */
  takes: z.array(BuildPicture),
  /** The take that goes in the storyboard: the one you chose, else the newest finished one. */
  picked: z.string().nullable(),
});
export type StoryboardPanel = z.infer<typeof StoryboardPanel>;

export const Storyboard = z.object({
  id: z.string(),
  shot_id: z.string(),
  number: z.number().int(),
  request: z.string(),
  panels: z.array(StoryboardPanel),
  /** The picks merged into one picture; null until you merge them. */
  sheet_url: z.string().nullable(),
  /** False once a panel's pick is no longer the one that was merged. */
  sheet_current: z.boolean(),
  /** The shot's description, plan or refs changed after it was drawn. */
  shot_changed: z.boolean(),
  created_at: z.string(),
});
export type Storyboard = z.infer<typeof Storyboard>;

export const ShotStoryboards = z.object({
  /** Newest first. */
  versions: z.array(Storyboard),
  /** The merged storyboard the prompt writer and the renders follow. */
  in_use: z.string().nullable(),
  /** Its merged picture goes to H3 with each render, beside the shot's own refs. */
  send: z.boolean(),
  /** Why the one in use can't go with a render. */
  send_problem: z.string().nullable(),
});
export type ShotStoryboards = z.infer<typeof ShotStoryboards>;

/** The chat where a shot's storyboard is worked out and its panels are drawn one at a time. */
export const StoryboardChat = z.object({
  /** Null until the first message. */
  id: z.string().nullable(),
  shot_id: z.string(),
  log: z.array(
    z.object({
      you: z.boolean(),
      text: z.string(),
      attachments: z.array(Attachment.extend({ url: z.string() })).optional(),
      /** The storyboard planned at this point. */
      board: z.string().optional(),
      /** The panel picture sent to the pods at this point. */
      panel: z.object({ board: z.string(), n: z.number().int(), job_id: z.string() }).optional(),
    }),
  ),
  running: z.boolean(),
  /** Why the shot can't have a storyboard now. */
  blocked: z.string().nullable(),
});
export type StoryboardChat = z.infer<typeof StoryboardChat>;

/** A shot's storyboards as one card in the Library: the one it follows, else the newest. */
export const StoryboardSummary = z.object({
  shot_id: z.string(),
  shot_code: z.string(),
  shot_title: z.string(),
  project_id: z.string(),
  project_name: z.string(),
  /** How many the shot has. */
  versions: z.number().int(),
  /** Null while it is only talked about. */
  storyboard: Storyboard.nullable(),
  in_use: z.boolean(),
});
export type StoryboardSummary = z.infer<typeof StoryboardSummary>;

export const PanelNumber = z.coerce.number().int().min(1).max(MAX_PANELS);
export const RetakePanelBody = z.object({
  /** New words for what it shows; left out, the same ones are drawn again. */
  view: z.string().trim().min(1).max(4000).optional(),
});
export const PickPanelBody = z.object({ job_id: z.string() });
export const UseStoryboardBody = z.object({
  storyboard_id: z.string().nullable(),
  send: z.boolean().optional(),
});
export type UseStoryboardBody = z.infer<typeof UseStoryboardBody>;
