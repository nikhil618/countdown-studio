import { FILM_FPS, TAIL_FRAMES, type Shot } from '@studio/shared';
import type { Db } from '../db/index.js';
import { getProject } from '../store/projects.js';
import { joinedSides } from '../store/joins.js';
import { guideShot } from '../store/promptguide.js';

/**
 * What a neighbouring shot says, for the prompt writer. Tags count each shot's own pictures and
 * voices, so <Subject 1> there is often someone else here: its tags become names.
 */
export function aboutShot(db: Db, s: Shot): string {
  const g = guideShot(db, s);
  const prompt = (s.prompt_sections?.description ?? '').replace(
    /<(Subject|Audio)\s+(\d+)>/gi,
    (_, kind: string, n: string) =>
      (kind.toLowerCase() === 'audio' ? g.voices : g.pictures)[Number(n) - 1]?.name ??
      'the subject',
  );
  return `${s.code}, ${s.title}: ${s.description}${prompt ? `\nIts prompt says: ${prompt}` : ''}`;
}

/**
 * The shots on either side of a normal cut, so hands, sides, direction and light carry over.
 * A shot this one is made onto is left out: joinBrief covers it, frames and all. One that carries
 * on from this shot remakes its last frames, so nothing may happen in those.
 */
export function cutBrief(db: Db, shot: Shot): string | undefined {
  const { shots } = getProject(db, shot.project_id);
  const at = shots.findIndex((s) => s.id === shot.id);
  if (at < 0) return undefined;
  const { after, before } = joinedSides(db, shot);
  const prev = after ? undefined : shots[at - 1];
  const later = before ? undefined : shots[at + 1];
  const carried = later?.join?.kind === 'continues' ? later : undefined;
  const next = carried ? undefined : later;
  const ending =
    carried &&
    `${carried.code} carries on from the end of ${shot.code} in one take, and makes the last ${(TAIL_FRAMES / FILM_FPS).toFixed(1)} seconds of ${shot.code} again. Finish every action and spoken line of ${shot.code} at least a second before the end. After that only the movement already under way goes on, in the same view: nothing new starts, and the camera doesn't change its move. This takes the place of the held pose at the end.

What comes next is ${aboutShot(db, carried)}`;
  if (!prev && !next) return ending;
  const text = [
    `The film cuts between ${shot.code} and the shots below. Use them only to keep the story straight across the cut. Never describe their action, name them or copy their framing.`,
  ];
  if (prev) text.push(`Just before the cut into ${shot.code}: ${aboutShot(db, prev)}`);
  if (next) text.push(`Just after the cut out of ${shot.code}: ${aboutShot(db, next)}`);
  text.push(
    `- When the action carries straight on, keep what carries over: which hand holds what, who stands on which side of the frame, which way people move and look, wet or damaged clothes, the light and the weather.
- Something that happens once, like a bag being torn away, happens in one shot only. Don't show it again, and don't show it early.
- When a neighbour is in another place or time, carry over only what the story does.
- What ${shot.code} itself says comes first. Tags count only the references of ${shot.code}: never add anyone or anything from a neighbour that it doesn't have.`,
  );
  if (ending) text.push(ending);
  return text.join('\n\n');
}
