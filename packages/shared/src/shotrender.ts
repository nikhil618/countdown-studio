import { z } from 'zod';
import { JoinState } from './join.js';

/** A finished take as the shot page shows it. Take 1 is the shot's oldest. */
export const TakeCard = z.object({
  job_id: z.string(),
  number: z.number().int(),
  in_cut: z.boolean(),
  /** Its data is saved. Without it, a shot is joined onto the finished video instead. */
  has_data: z.boolean(),
  /** The frame nearest the open shot; for the open shot itself, one from the middle. */
  picture_url: z.string().nullable(),
});
export type TakeCard = z.infer<typeof TakeCard>;

/** How the open shot meets the shot beside it. */
export const ShotSeam = z.object({
  shot_id: z.string(),
  code: z.string(),
  title: z.string(),
  take: TakeCard.nullable(),
  /** That shot is being rendered, and has no take in the cut yet: this one can queue behind it. */
  coming: z.boolean(),
  state: z.union([z.literal('cut'), JoinState]),
  /** The other shot made this join, so it is changed over there. */
  theirs: z.boolean(),
  /** What the state means and what to do next. */
  note: z.string(),
  /** A take of the open shot that fits this join but isn't in the cut. */
  fits: z.object({ job_id: z.string(), number: z.number().int() }).nullable(),
  /** A short clip that plays across the join; null unless the two takes fit together. */
  clip_url: z.string().nullable(),
});
export type ShotSeam = z.infer<typeof ShotSeam>;

/** Seconds of each take that the clip across a join plays. */
export const JOIN_CLIP_S = 2;

/** `problem`: it stopped there, or finished with something worth a look. */
export const RenderStep = z.object({
  name: z.string(),
  detail: z.string(),
  state: z.enum(['todo', 'now', 'done', 'problem']),
});
export type RenderStep = z.infer<typeof RenderStep>;

export const ShotRender = z.object({
  shot_id: z.string(),
  take: TakeCard.nullable(),
  before: ShotSeam.nullable(),
  after: ShotSeam.nullable(),
  /**
   * The shots of this one's unbroken take that still need a render, first to last, when there is
   * more than one: they can all be sent at once.
   */
  run: z.array(z.string()).nullable(),
  /** The frame the next render starts from, or the one being made did. */
  handoff: z
    .object({ picture_url: z.string(), code: z.string(), number: z.number().int() })
    .nullable(),
  /** What the render under way was sent with, else what the next one would be. */
  plan: z.object({
    starts: z.string(),
    ends: z.string(),
    /** Whose look the clip is pulled toward; null when that is off. */
    look: z.string().nullable(),
    /** The blockout its camera and staging follow; null when none guides it. */
    guide: z.string().nullish(),
    size: z.string().nullable(),
    workflow: z.string().nullable(),
    /** null: a new one is picked. */
    seed: z.number().int().nullable(),
  }),
  /** The render under way, else the last one. */
  job: z
    .object({
      id: z.string(),
      busy: z.boolean(),
      steps: z.array(RenderStep),
      /** Set while the pod is rendering it. */
      render_started_at: z.string().nullable(),
      /** From earlier renders of the same workflow; null when there are none to go by. */
      estimate: z.object({ seconds: z.number(), renders: z.number().int() }).nullable(),
    })
    .nullable(),
});
export type ShotRender = z.infer<typeof ShotRender>;

/** 3 min 34 s. */
export const inMinutes = (seconds: number) => {
  const s = Math.max(0, Math.round(seconds));
  return `${s >= 60 ? `${Math.floor(s / 60)} min ` : ''}${s % 60} s`;
};
