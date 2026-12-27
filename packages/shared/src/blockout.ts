import { z } from 'zod';

/**
 * A blockout: a shot played with plain 3D shapes, to settle where everyone is and how the camera
 * moves before H3 renders it. The model writes the scene; the studio draws it.
 *
 * Metres, seconds and degrees. +X is right, +Y is up, -Z is away from the viewer. Turned 0 faces
 * -Z, 90 faces +X. Every field is required and unbounded here, because models that answer in a
 * fixed shape don't take optional fields or limits well; the studio checks the values itself.
 */

const n = z.number();

export const BLOCKOUT_SET_SHAPES = [
  'box',
  'cylinder',
  'sphere',
  'cone',
  'ramp',
  'stairs',
  'grate',
] as const;
export const BLOCKOUT_THING_SHAPES = ['box', 'cylinder', 'sphere', 'cone', 'claw', 'car'] as const;
export const BLOCKOUT_POSES = ['stand', 'crouch', 'kneel', 'sit', 'lie'] as const;
export const BLOCKOUT_STYLES = ['smooth', 'handheld', 'drone', 'fpv'] as const;
export const BLOCKOUT_MOVES = ['hold', 'travel', 'orbit', 'follow'] as const;

const SetPiece = z.object({
  name: z.string(),
  shape: z.enum(BLOCKOUT_SET_SHAPES),
  x: n.describe('Middle, left to right'),
  y: n.describe('Height of its underside; 0 is the ground'),
  z: n.describe('Middle, near to far'),
  w: n.describe('Size along x before turning'),
  h: n.describe('Height'),
  d: n.describe('Size along z before turning'),
  turn: n.describe('Degrees around the vertical; 0 for most pieces'),
  tone: z.enum(['dark', 'mid', 'light']),
});

const PersonMark = z.object({
  t: n.describe('Seconds from the start of the shot'),
  x: n,
  y: n.describe('Height of the ground under them; usually 0'),
  z: n,
  facing: n.describe('0 faces away (-z), 90 right (+x), 180 toward the viewer (+z), 270 left'),
  pose: z.enum(BLOCKOUT_POSES),
  reach: z.enum(['none', 'left', 'right', 'both']).describe('Which hand reaches out at this mark'),
  reach_x: n.describe('Where the hand goes; 0 when nothing reaches'),
  reach_y: n,
  reach_z: n,
});

const Person = z.object({
  name: z.string(),
  height: n.describe('About 1.75 for an adult, 1.5 for a young teenager'),
  marks: z.array(PersonMark),
});

const ThingMark = z.object({
  t: n,
  x: n,
  y: n.describe('Height of its underside'),
  z: n,
  turn: n,
  tilt: n.describe('Degrees tipped forward; 0 upright'),
  held_by: z
    .string()
    .describe('Name of the person or thing that has it from this mark on, or empty'),
  hand: z.enum(['left', 'right']),
});

const Thing = z.object({
  name: z.string(),
  shape: z.enum(BLOCKOUT_THING_SHAPES),
  w: n,
  h: n,
  d: n,
  marks: z.array(ThingMark),
});

const Aim = z.object({
  at: z.string().describe('Name of a person or thing to keep in frame, or "point"'),
  x: n.describe('For a point, where it is. For a person or thing, an offset, usually 0'),
  y: n.describe('For a point, its height. For a person or thing, the height above its base'),
  z: n,
});

const CameraMove = z.object({
  move: z.enum(BLOCKOUT_MOVES),
  from: n.describe('Starts, in seconds'),
  to: n.describe('Ends, in seconds'),
  x: n.describe(
    'travel: where the camera ends. follow: how far right (+x) of the subject it stays',
  ),
  y: n.describe('travel and orbit: the height it ends at. follow: height above the subject’s base'),
  z: n.describe(
    'travel: where the camera ends. follow: how far nearer (+z) or beyond (-z) it stays',
  ),
  around: n.describe('orbit: degrees around the aim; plus is to the camera’s right, minus left'),
  distance: n.describe('orbit: distance from the aim it ends at, or 0 to keep the distance'),
  aim: Aim,
  lens: n.describe('Focal length in mm at the end of the move'),
});

export const BlockoutScene = z.object({
  summary: z.string().describe('One or two sentences on the staging and the camera, for the user'),
  ground: z.boolean().describe('A flat floor at height 0; false when the set brings its own'),
  set: z.array(SetPiece),
  people: z.array(Person),
  things: z.array(Thing),
  camera: z.object({
    style: z.enum(BLOCKOUT_STYLES),
    x: n.describe('Where the camera starts'),
    y: n,
    z: n,
    aim: Aim,
    lens: n.describe('Focal length in mm: 21-28 wide, 35-50 normal, 65-100 close'),
    moves: z.array(CameraMove),
  }),
});
export type BlockoutScene = z.infer<typeof BlockoutScene>;
export type BlockoutAim = z.infer<typeof Aim>;

export const BlockoutStatus = z.enum(['writing', 'drawing', 'ready', 'failed']);
export type BlockoutStatus = z.infer<typeof BlockoutStatus>;

/** One version of a shot's blockout, as the shot page shows it. */
export const Blockout = z.object({
  id: z.string(),
  shot_id: z.string(),
  number: z.number().int(),
  /** What was asked for. */
  request: z.string(),
  /** The version it changes, when it isn't a new start. */
  from_number: z.number().int().nullable(),
  status: BlockoutStatus,
  /** 0 to 1 while it is being drawn. */
  progress: z.number(),
  error: z.string().nullable(),
  summary: z.string(),
  /** The camera, move by move, in H3's words. */
  camera: z.array(z.string()),
  /** Which color stands for whom. */
  cast: z.array(z.object({ name: z.string(), color: z.string(), hex: z.string() })),
  /** What the studio's checks found and the model didn't fix. */
  notes: z.array(z.string()),
  /** Worth knowing before a render, but not a mistake: faces that will come out small. */
  tips: z.array(z.string()),
  duration_s: z.number(),
  frames: z.number().int().nullable(),
  video_url: z.string().nullable(),
  depth_url: z.string().nullable(),
  created_at: z.string(),
});
export type Blockout = z.infer<typeof Blockout>;

/** What the shot page needs to play a version live in 3D. */
export const BlockoutPlay = z.object({
  scene: BlockoutScene,
  duration_s: z.number(),
  /** The size of its clips. */
  w: z.number().int(),
  h: z.number().int(),
});
export type BlockoutPlay = z.infer<typeof BlockoutPlay>;

export const ShotBlockouts = z.object({
  /** Newest first. */
  versions: z.array(Blockout),
  /** The version that guides this shot's renders; null when none does. */
  guide_id: z.string().nullable(),
  /** Why the guide can't be sent as it is, with what to do; null when it can. */
  guide_problem: z.string().nullable(),
});
export type ShotBlockouts = z.infer<typeof ShotBlockouts>;

export const MakeBlockoutBody = z.object({
  request: z.string().trim().max(8000).default(''),
  /** Change this version instead of starting again. */
  from_id: z.string().optional(),
});
export type MakeBlockoutBody = z.input<typeof MakeBlockoutBody>;

export const SetGuideBody = z.object({ blockout_id: z.string().nullable() });

/** Camera wording the shot page offers, added to the description when picked. */
export const CAMERA_PICKS = [
  { name: 'Hold', words: 'The camera holds still.' },
  { name: 'Push in', words: 'The camera pushes in slowly to a close view of the face.' },
  { name: 'Pull out', words: 'The camera pulls back slowly to show the whole place.' },
  { name: 'Orbit', words: 'The camera circles halfway around the subject.' },
  {
    name: 'Crane down',
    words: 'The camera starts high above and cranes down to eye level.',
  },
  { name: 'Crane up', words: 'The camera starts low and cranes up to look down on the scene.' },
  { name: 'Follow', words: 'The camera follows behind the subject at walking pace.' },
  { name: 'Drone', words: 'A drone shot flies in over the place and comes down to the subject.' },
  { name: 'FPV', words: 'A fast FPV flight weaves through the place and ends on the subject.' },
  { name: 'Handheld', words: 'The camera is handheld, close to the subject.' },
] as const;
