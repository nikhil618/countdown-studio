import type { Shot } from '@studio/shared';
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
 * A shot in one take with this one is left out: joinBrief covers it, frames and all.
 */
export function cutBrief(db: Db, shot: Shot): string | undefined {
  const { shots } = getProject(db, shot.project_id);
  const at = shots.findIndex((s) => s.id === shot.id);
  if (at < 0) return undefined;
  const { after, before } = joinedSides(db, shot);
  const prev = after ? undefined : shots[at - 1];
  const next = before ? undefined : shots[at + 1];
  if (!prev && !next) return undefined;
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
  return text.join('\n\n');
}
