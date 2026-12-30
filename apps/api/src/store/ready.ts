import { and, eq, inArray } from 'drizzle-orm';
import {
  ON_POD_STATUSES,
  joinPromptSections,
  type PreflightProblem,
  type Shot,
  type ShotReady,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { jobs, proposals } from '../db/schema.js';
import { joinedSides } from './joins.js';
import { planShot, preflight } from './jobs.js';
import { checkShotPrompt } from './promptguide.js';
import { shotDtos } from './shots.js';

/** What the Director suggested for a shot that the filmmaker has yet to decide on. */
export function openSuggestions(db: Db, shot: Shot) {
  return db
    .select()
    .from(proposals)
    .where(and(eq(proposals.shotId, shot.id), eq(proposals.status, 'pending')))
    .all()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** How many pictures and voices a render of the shot would send, if that is known yet. */
function sends(db: Db, id: string) {
  try {
    const { pictures, audios } = planShot(db, id, {});
    return { pictures: pictures.length, audios: audios.length };
  } catch {
    return undefined; // Why it can't be planned is one of the problems the checks list.
  }
}

/**
 * Where each of these shots stands on the way to a render, in the order they play. The same
 * checks as staging, with two differences: a prompt that waits for a yes is checked as if it had
 * one, and a shot joined to another one of these isn't held against its missing take, because
 * staging them together renders them in order.
 */
export function shotsReady(db: Db, projectId: string, ids: string[]): ShotReady[] {
  const want = new Set(ids);
  return shotDtos(db, projectId)
    .filter((s) => want.has(s.id))
    .map((s) => {
      const pf = preflight(db, s.id);
      const open = openSuggestions(db, s);
      const changes = open.filter((p) => p.kind !== 'set_prompt');
      const written = !!joinPromptSections(s.prompt_sections);
      const suggested = written ? undefined : open.findLast((p) => p.kind === 'set_prompt');
      const sides = joinedSides(db, s);
      const beside = [sides.after, sides.before].filter((x) => !!x);
      const together = beside.length > 0 && beside.every((x) => x.cut_job_id || want.has(x.id));
      const guide = suggested
        ? checkShotPrompt(
            db,
            s,
            (suggested.after as { prompt_sections: Record<string, string> }).prompt_sections,
            sends(db, s.id),
          )
        : { problems: [], warnings: [] };
      const problems: PreflightProblem[] = [
        ...pf.problems.filter(
          (p) => !(p.code === 'JOIN_NO_TAKE' && together) && !(p.code === 'NO_PROMPT' && suggested),
        ),
        ...guide.problems,
      ];
      const made = db
        .select({ status: jobs.status })
        .from(jobs)
        .where(
          and(
            eq(jobs.shotId, s.id),
            eq(jobs.kind, 'shot_video'),
            // One lost with its pod may never come, so the shot can be staged again.
            inArray(jobs.status, ['staged', 'succeeded', 'queued', ...ON_POD_STATUSES]),
          ),
        )
        .all();
      const state: ShotReady['state'] = made.some((j) => j.status !== 'succeeded')
        ? 'staged'
        : made.length
          ? 'rendered'
          : changes.length
            ? 'accept'
            : problems.length
              ? 'fix'
              : suggested
                ? 'accept'
                : 'ready';
      return {
        ...{ shot_id: s.id, code: s.code, title: s.title, state },
        // A prompt is only worth a yes once the shot under it is settled.
        suggestions: (changes.length ? changes : suggested ? [suggested] : []).map((p) => p.id),
        problems,
        // Whether a pod is on is shown on Render, and says nothing about the shot.
        warnings: [...pf.warnings, ...guide.warnings].filter((w) => w.code !== 'NO_POD'),
      };
    });
}
