import { and, eq, inArray } from 'drizzle-orm';
import {
  checkPrompt,
  wrongPlaces,
  type GuideCheck,
  type GuideShot,
  type Shot,
} from '@studio/shared';
import { promptStyle } from './clipstyle.js';
import { heldSeconds } from './joins.js';
import { wordsFor } from './shots.js';
import { voiceNames } from './voices.js';
import type { Db } from '../db/index.js';
import { assetVersions, projectAssets, projects } from '../db/schema.js';

/** What the prompt guide needs to know about a shot: its length, frame shape and refs in load order. */
export function guideShot(db: Db, shot: Shot): GuideShot {
  const project = db
    .select({ frameShape: projects.frameShape })
    .from(projects)
    .where(eq(projects.id, shot.project_id))
    .get();
  const ids = shot.refs.map((r) => r.asset_id);
  const versions = new Map(
    ids.length
      ? db
          .select({ id: assetVersions.assetId, version: assetVersions })
          .from(projectAssets)
          .innerJoin(
            assetVersions,
            and(
              eq(assetVersions.assetId, projectAssets.assetId),
              eq(assetVersions.version, projectAssets.version),
            ),
          )
          .where(
            and(eq(projectAssets.projectId, shot.project_id), inArray(projectAssets.assetId, ids)),
          )
          .all()
          .map((a) => [a.id, a.version])
      : [],
  );
  const own = voiceNames(db, shot);
  return {
    duration_s: shot.duration_s,
    frame_shape: project?.frameShape ?? '16:9',
    pictures: shot.refs
      .filter((r) => r.role === 'picture')
      .map((r) => ({
        name: r.name,
        kind: r.kind,
        exact_words: versions.has(r.asset_id) ? wordsFor(versions.get(r.asset_id)!, r.picture) : '',
        ...(r.sheet && { sheet: true }),
        ...(own.has(r.asset_id) && { voice: own.get(r.asset_id)! }),
      })),
    voices: shot.refs
      .filter((r) => r.role === 'voice')
      .map((r) => ({ name: r.name, of: r.voice_of })),
    held: heldSeconds(db, shot),
    ...(shot.card && { carded: true }),
    style: promptStyle(db, shot),
  };
}

/**
 * Checks a shot's prompt (or the given sections) against the guide. `slots` limits the
 * pictures and voices to what the workflow actually sends, so a tag for a dropped file fails.
 */
export function checkShotPrompt(
  db: Db,
  shot: Shot,
  sections: Record<string, string> | null = shot.prompt_sections,
  slots?: { pictures: number; audios: number },
): GuideCheck {
  const g = guideShot(db, shot);
  if (slots) {
    g.pictures = g.pictures.slice(0, slots.pictures);
    g.voices = g.voices.slice(0, slots.audios);
  }
  const check = checkPrompt(sections, g);
  const wrong = wrongPlaces(shot).map((p) => ({
    code: 'PLACE_MISMATCH',
    message: `The picture of ${p.name} doesn't show what this shot's camera sees. ${p.why} It will pull the background toward itself; swap it or take it off the shot.`,
  }));
  return { ...check, warnings: [...wrong, ...check.warnings] };
}
