import { z } from 'zod';
import { BuildPicture } from './llm.js';

/**
 * A shot's storyboard: a few moments of its one take, each drawn on its own from the shot's
 * Picture refs. Every panel can be made again; the picks are merged into one picture.
 */
export const MIN_PANELS = 4;
export const MAX_PANELS = 6;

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

/** What a render sends H3 beside the shot's own refs. */
export const StoryboardSend = z.enum(['opening', 'sheet', 'none']);
export type StoryboardSend = z.infer<typeof StoryboardSend>;

export const ShotStoryboards = z.object({
  /** Newest first. */
  versions: z.array(Storyboard),
  /** The merged storyboard the prompt writer and the renders follow. */
  in_use: z.string().nullable(),
  send: StoryboardSend,
  /** Why the one in use can't go with a render. */
  send_problem: z.string().nullable(),
});
export type ShotStoryboards = z.infer<typeof ShotStoryboards>;

export const PanelNumber = z.coerce.number().int().min(1).max(MAX_PANELS);
export const RetakePanelBody = z.object({
  /** New words for what it shows; left out, the same ones are drawn again. */
  view: z.string().trim().min(1).max(4000).optional(),
});
export const PickPanelBody = z.object({ job_id: z.string() });
export const UseStoryboardBody = z.object({
  storyboard_id: z.string().nullable(),
  send: StoryboardSend.optional(),
});
export type UseStoryboardBody = z.infer<typeof UseStoryboardBody>;
