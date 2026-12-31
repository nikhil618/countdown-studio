import { z } from 'zod';
import { SceneCard, SceneLook, ShotCard } from './cards.js';
import { ProjectPattern, ShotStyle } from './clips.js';
import { ShotJoin } from './join.js';

// ---------- Library ----------

export const AssetKind = z.enum([
  'character',
  'costume',
  'scene',
  'prop',
  'layout',
  'voice',
  'music',
]);
export type AssetKind = z.infer<typeof AssetKind>;

export const AssetVersion = z.object({
  version: z.number().int().positive(),
  sha256: z.string(),
  filename: z.string(),
  mime: z.string(),
  bytes: z.number().int().nonnegative(),
  url: z.string(),
  created_at: z.string(),
  /** What its cover shows, such as Full sheet; empty for the look it was made from. */
  cover: z.string().default(''),
  /** Exact words used in every prompt with this version. */
  exact_words: z.string().default(''),
  /** Its other pictures. */
  views: z
    .array(
      z.object({
        name: z.string(),
        sha256: z.string(),
        url: z.string(),
        /** Exact words for shots that use this picture; left out, they use the version's. */
        words: z.string().optional(),
      }),
    )
    .default([]),
});
export type AssetVersion = z.infer<typeof AssetVersion>;

export const AssetUse = z.object({
  project_id: z.string(),
  project_name: z.string(),
  shot_id: z.string(),
  shot_code: z.string(),
  /** The project is archived, so this doesn't keep the asset from being removed. */
  archived: z.boolean().default(false),
});
export type AssetUse = z.infer<typeof AssetUse>;

export const Asset = z.object({
  id: z.string(),
  kind: AssetKind,
  name: z.string(),
  notes: z.string(),
  /** Exact words used for this asset in every prompt; the current version's. */
  exact_words: z.string(),
  /** A character's own voice from the library. */
  voice: z.object({ id: z.string(), name: z.string(), url: z.string() }).nullable().default(null),
  /** Free labels. Imports that share a tag can be combined into one character. */
  tags: z.array(z.string()).default([]),
  current_version: z.number().int().positive(),
  latest: AssetVersion,
  created_at: z.string(),
  updated_at: z.string(),
  /** Projects that have brought this asset in, with the version each pins. */
  projects: z.array(z.object({ project_id: z.string(), version: z.number().int() })),
  used_by: z.array(AssetUse),
});
export type Asset = z.infer<typeof Asset>;

export const AssetDetail = Asset.extend({ versions: z.array(AssetVersion) });
export type AssetDetail = z.infer<typeof AssetDetail>;

export const ImportResult = z.object({ asset: AssetDetail, deduplicated: z.boolean() });
export type ImportResult = z.infer<typeof ImportResult>;

export const Tag = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .transform((t) => t.toLowerCase());

export const PatchAssetBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    notes: z.string().max(10_000),
    /** Changes the words of the current version. */
    exact_words: z.string().max(10_000),
    tags: z.array(Tag).max(20),
    /** Characters: their voice asset, or null for none. */
    voice_id: z.string().nullable(),
  })
  .partial();

export const MAX_ASSET_PICTURES = 20;

/** What a version's first picture is called when it has no name of its own. */
export const LOOK_NAME = 'Look';

/**
 * Saves an asset's pictures and words. New pictures make a new version; with the same pictures
 * the words change on the version it has.
 */
export const EditAssetBody = z.object({
  /** The version being edited, so two edits can't overwrite each other. */
  base_version: z.number().int().positive(),
  /** The first one is the cover. */
  pictures: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        /** Its own words, for shots that use it. Left out, they stay; empty, it has none. */
        words: z.string().max(10_000).optional(),
      }),
    )
    .min(1)
    .max(MAX_ASSET_PICTURES),
  exact_words: z.string().max(10_000),
  /** Projects to move to the saved version. Others keep theirs. */
  project_ids: z.array(z.string()).max(500).default([]),
});
export type EditAssetBody = z.infer<typeof EditAssetBody>;

/** Makes an older version current again. */
export const UseVersionBody = z.object({
  version: z.number().int().positive(),
  project_ids: z.array(z.string()).max(500).default([]),
});
export type UseVersionBody = z.infer<typeof UseVersionBody>;

/** A picture uploaded for an asset, not saved on it yet. */
export const UploadedPicture = z.object({
  sha256: z.string(),
  filename: z.string(),
  url: z.string(),
});
export type UploadedPicture = z.infer<typeof UploadedPicture>;

/** Asks a model whether an asset's words describe its picture. */
export const CheckWordsBody = z.object({
  kind: z.enum(['character', 'scene', 'prop']),
  name: z.string().trim().max(200).default(''),
  words: z.string().max(10_000),
  /** What the picture was made from; used only when there are no words yet. */
  about: z.string().max(20_000).default(''),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  project_id: z.string().optional(),
});
export type CheckWordsBody = z.input<typeof CheckWordsBody>;
export const WordsCheck = z.object({
  /** What the picture shows that the words leave out or say differently. */
  differences: z.array(z.object({ picture: z.string(), words: z.string() })),
  /** The words with those differences put right; the same words when there are none. */
  suggestion: z.string(),
});
export type WordsCheck = z.infer<typeof WordsCheck>;

/** Turns every picture that shares a tag into one asset: one main picture, the rest as views. */
export const CombineTagBody = z.object({
  tag: Tag,
  kind: z.enum(['character', 'costume', 'scene', 'prop']).default('character'),
  name: z.string().trim().min(1).max(200).optional(),
  /** The picture to use as the main one; the first tagged picture otherwise. */
  main_id: z.string().optional(),
  /** Also bring it into this project. */
  project_id: z.string().optional(),
  /** Remove the separate imports afterwards, except any a shot still uses. */
  remove_sources: z.boolean().default(true),
});
export type CombineTagBody = z.infer<typeof CombineTagBody>;
export const CombineTagResult = z.object({
  asset: AssetDetail,
  combined: z.number().int(),
  removed: z.number().int(),
  kept: z.array(z.string()),
});
export type PatchAssetBody = z.infer<typeof PatchAssetBody>;

// ---------- Projects ----------

export const FrameShape = z.enum(['16:9', '9:16', '1:1', '2.39:1']);
export type FrameShape = z.infer<typeof FrameShape>;

export const ProjectAsset = z.object({
  asset_id: z.string(),
  kind: AssetKind,
  /** What this project calls it. The library can have it under another name. */
  name: z.string(),
  /** Its other names: the library's, and any this project also uses for it. */
  also: z.array(z.string()).default([]),
  /** Version this project pins. */
  version: z.number().int().positive(),
  /** Newest version in the library; differs from `version` when the library has moved on. */
  latest_version: z.number().int().positive(),
  url: z.string(),
  /** A character's voice asset. */
  voice_id: z.string().nullable().default(null),
  /** Its other pictures, any of which a shot can use instead of the usual one. */
  views: z.array(z.object({ name: z.string(), url: z.string() })).default([]),
});
export type ProjectAsset = z.infer<typeof ProjectAsset>;

const plainName = (s: string) => s.trim().toLowerCase();

/** The project's asset that goes by this name, whatever the library calls it. */
export function assetNamed<T extends Pick<ProjectAsset, 'name' | 'also'>>(
  assets: T[],
  name: string,
): T | undefined {
  const want = plainName(name);
  return (
    assets.find((a) => plainName(a.name) === want) ??
    assets.find((a) => a.also.some((x) => plainName(x) === want))
  );
}

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  story: z.string(),
  direction: z.string(),
  frame_shape: FrameShape,
  /** How its story is broken up into clips. */
  pattern: ProjectPattern.default('takes'),
  revision: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  /** When it was put away; null for a project in use. */
  archived_at: z.string().nullable().default(null),
  counts: z.object({ shots: z.number().int(), rendered: z.number().int() }),
});
export type Project = z.infer<typeof Project>;

export const CreateProjectBody = z.object({
  name: z.string().trim().min(1).max(200),
  story: z.string().max(1_000_000).default(''),
  direction: z.string().max(100_000).default(''),
  frame_shape: FrameShape.default('16:9'),
  pattern: ProjectPattern.default('cuts'),
  /** Library assets to bring in, pinned at their current version. */
  asset_ids: z.array(z.string()).max(5000).default([]),
});
export type CreateProjectBody = z.input<typeof CreateProjectBody>;

export const PatchProjectBody = z.object({
  expected_revision: z.number().int(),
  name: z.string().trim().min(1).max(200).optional(),
  story: z.string().max(1_000_000).optional(),
  direction: z.string().max(100_000).optional(),
  frame_shape: FrameShape.optional(),
  pattern: ProjectPattern.optional(),
});
export type PatchProjectBody = z.infer<typeof PatchProjectBody>;

export const ArchiveProjectBody = z.object({ archived: z.boolean() });

export const DeleteProjectBody = z.object({ confirmation: z.string() });

export const PinAssetBody = z.object({
  version: z.number().int().positive().optional(),
  /** What the project calls it, when that isn't its library name. */
  name: z.string().trim().min(1).max(200).optional(),
});

// ---------- Shots ----------

export const ShotStatus = z.enum([
  'draft',
  'needs_review',
  'approved',
  'queued',
  'running',
  'succeeded',
  'failed',
  'blocked',
]);
export type ShotStatus = z.infer<typeof ShotStatus>;

export const PromptSections = z.record(z.string(), z.string());

export const ShotRef = z.object({
  asset_id: z.string(),
  role: z.enum(['picture', 'voice']),
  name: z.string(),
  kind: AssetKind,
  version: z.number().int(),
  url: z.string(),
  /** The picture is a character's full sheet: every side and the face, in one picture. */
  sheet: z.boolean().optional(),
  /** Which of the asset's other pictures the shot uses; left out for the usual one. */
  picture: z.string().optional(),
  /** For a voice: the character it belongs to, as this project calls them. */
  voice_of: z.string().optional(),
});
export type ShotRef = z.infer<typeof ShotRef>;

/** A reference as people and the Director name it: "Kai", or "Kai (Dry clothes)". */
export const refLabel = (r: Pick<ShotRef, 'name' | 'picture'>) =>
  r.picture ? `${r.name} (${r.picture})` : r.name;

/** Where a shot's action is, where its camera stands and what the camera sees. */
export const ShotStaging = z.object({
  action_in: z.string(),
  camera_in: z.string(),
  camera_sees: z.string(),
  /** Whether each place picture shows what the camera sees; null when they weren't compared. */
  places: z
    .array(
      z.object({
        asset_id: z.string(),
        version: z.number().int(),
        name: z.string(),
        fits: z.boolean(),
        why: z.string(),
      }),
    )
    .nullable(),
});
export type ShotStaging = z.infer<typeof ShotStaging>;

export const Shot = z.object({
  id: z.string(),
  project_id: z.string(),
  /** Display code, for example S4-C1: part number and shot number within the part. */
  code: z.string(),
  position: z.number().int(),
  part: z.string(),
  title: z.string(),
  description: z.string(),
  duration_s: z.number(),
  /** One take, or a clip with timed cuts inside. */
  style: ShotStyle.default('take'),
  status: ShotStatus,
  prompt_sections: PromptSections.nullable(),
  /** Written by the Director before it picks refs; cleared when the description changes. */
  staging: ShotStaging.nullable(),
  /** Its shot card: what it is for, how it is framed and played. */
  card: ShotCard.nullable(),
  /** Why the card no longer fits the shots this one is a single take with; null when it does. */
  card_stale: z.string().nullable(),
  refs: z.array(ShotRef),
  /** The take in the cut, if you chose one. */
  cut_job_id: z.string().nullable(),
  /** Set when it plays as one take with the shot before it; null for a cut. */
  join: ShotJoin.nullable(),
  /** Its joined renders keep the look of the first take in the chain. */
  hold_look: z.boolean(),
  revision: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Shot = z.infer<typeof Shot>;

export const ProjectDetail = z.object({
  project: Project,
  /** Its scenes, each with its scene card. */
  parts: z.array(
    z.object({
      number: z.number().int(),
      title: z.string(),
      card: SceneCard.nullable(),
      /** What its characters wear, where that was settled or needs settling. */
      looks: z.array(SceneLook).default([]),
    }),
  ),
  shots: z.array(Shot),
  assets: z.array(ProjectAsset),
});
export type ProjectDetail = z.infer<typeof ProjectDetail>;

export const NewShot = z.object({
  part: z.string().trim().max(200).default(''),
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20_000).default(''),
  duration_s: z.number().positive().max(120).default(5),
  /** Left out, the project's pattern decides; a shot made as one take with another is one take. */
  style: ShotStyle.optional(),
});

export const CreateShotsBody = z.object({
  request_id: z.string().min(1).max(128),
  /** Insert after this shot; omit to append at the end. */
  after_shot_id: z.string().optional(),
  /** Insert before this shot instead, or between the two when both are given. */
  before_shot_id: z.string().optional(),
  /**
   * Play as one unbroken take with the shots named above, and with each other. They take over
   * that shot's part, characters, props and voices.
   */
  one_take: z.boolean().default(false),
  shots: z.array(NewShot).min(1).max(100),
});
export type CreateShotsBody = z.input<typeof CreateShotsBody>;

export const PatchShotBody = z.object({
  expected_revision: z.number().int(),
  part: z.string().trim().max(200).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().max(20_000).optional(),
  duration_s: z.number().positive().max(120).optional(),
  style: ShotStyle.optional(),
  status: ShotStatus.optional(),
  prompt_sections: PromptSections.nullable().optional(),
  /** null clears the shot card. */
  card: ShotCard.nullable().optional(),
  /** Where the action and the camera are; null clears it. Left out, a new description clears it. */
  staging: ShotStaging.nullable().optional(),
  /** New 0-based position in the project's shot order. */
  position: z.number().int().min(0).optional(),
});
export type PatchShotBody = z.input<typeof PatchShotBody>;

export const ShotMaterialsBody = z.object({
  expected_revision: z.number().int(),
  refs: z
    .array(
      z.object({
        asset_id: z.string(),
        role: z.enum(['picture', 'voice']),
        /** One of the asset's other pictures, or empty for the usual one. Left out, it stays. */
        picture: z.string().max(200).optional(),
      }),
    )
    .max(16),
});
export type ShotMaterialsBody = z.infer<typeof ShotMaterialsBody>;

export const DeleteShotBody = z.object({ expected_revision: z.number().int() });

export const DeleteTakesBody = z.object({
  job_ids: z.array(z.string()).min(1).max(1000),
  /** Why, for the lasting record of takes (TakeReason in film.ts). */
  reason: z.enum(['deformed', 'framing', 'look', 'cut', 'sound', 'other']).optional(),
});

/** The place pictures on a shot that don't show what its camera sees. */
export function wrongPlaces(shot: Pick<Shot, 'refs' | 'staging'>) {
  return (shot.staging?.places ?? []).filter(
    (p) =>
      !p.fits &&
      // Only the usual picture was compared; another one was picked for this shot by hand.
      shot.refs.some((r) => r.asset_id === p.asset_id && r.version === p.version && !r.picture),
  );
}

/** The shots that the one at `i` plays as a single take with, on either side. */
export const takeSides = <T extends Pick<Shot, 'join'>>(all: T[], i: number) => ({
  prev: all[i]?.join ? all[i - 1] : undefined,
  next: all[i + 1]?.join ? all[i + 1] : undefined,
});
