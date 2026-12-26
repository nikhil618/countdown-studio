import { z } from 'zod';
import { FILM_FPS } from './fps.js';

/**
 * Two shots played as one unbroken take. The later-rendered shot holds 22 frames of the other's
 * take, so both clips share those frames and the film cuts one copy out.
 */

/** Frames a joined clip shares with its neighbour. */
export const JOIN_FRAMES = 22;
/** H3 slows down as a clip ends, so a shot that carries on leaves the last frames out. */
export const TAIL_FRAMES = 17;
/** Whole 17-frame steps that clear the frames a take already holds from another one. */
export const PAST_HELD_FRAMES = 34;
/** H3 keeps 40 steps of sound a second. */
const SOUND_HZ = 40;

/**
 * Seconds that held sound plays late in the clip that holds it. It starts on H3's nearest sound
 * step, up to a hundredth of a second off the frame it belongs to. `from` is the frame it was read
 * at in the other take, or null when it was made from the video at the exact place; `to` is the
 * frame it was put at.
 */
export function soundShift(from: number | null, to = 0): number {
  const off = (frame: number) =>
    frame / FILM_FPS - Math.round((frame * SOUND_HZ) / FILM_FPS) / SOUND_HZ;
  return (from === null ? 0 : off(from)) - off(to);
}

/** The most frames H3 is trained to make in one clip, about 15 seconds. */
export const MAX_FRAMES = 362;

/**
 * waiting: the take to join onto isn't there yet. ready: the other shot can be rendered.
 * joined: both takes in the cut fit together. stale: a take changed, so they no longer do.
 */
export const JoinState = z.enum(['waiting', 'ready', 'joined', 'stale']);
export type JoinState = z.infer<typeof JoinState>;

/**
 * One unbroken take across a shot's start. `continues`: this shot is rendered from the end of the
 * one before. `led_into`: the one before is rendered to end where this shot starts, which is that
 * shot's own setting.
 */
export const ShotJoin = z.object({
  kind: z.enum(['continues', 'led_into']),
  prev_shot_id: z.string(),
  state: JoinState,
  /** What to do next, or that nothing is left to do. */
  note: z.string(),
});
export type ShotJoin = z.infer<typeof ShotJoin>;

/** A shot's own ends: true joins the take beside it, false cuts. Neither changes another shot. */
export const SetJoinBody = z.object({
  /** Start on the end of the shot before. */
  start: z.boolean().optional(),
  /** End on the start of the shot after. */
  end: z.boolean().optional(),
  /** Keep the look of the first take it is joined to. An experiment, off until switched on. */
  hold_look: z.boolean().optional(),
});
export type SetJoinBody = z.infer<typeof SetJoinBody>;

/** The takes a clip was built onto, or will be once they are rendered. */
export const JobJoins = z.object({
  /** It starts on the end of this take. */
  after: z.object({ job_id: z.string(), shot_id: z.string() }).nullable(),
  /** It ends on the start of this take. */
  before: z.object({ job_id: z.string(), shot_id: z.string() }).nullable(),
  /** Its color and texture were pulled toward this take. */
  look: z.object({ job_id: z.string(), shot_id: z.string() }).nullable(),
});
export type JobJoins = z.infer<typeof JobJoins>;
