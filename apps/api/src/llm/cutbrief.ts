import { FILM_FPS, JOIN_FRAMES, TAIL_FRAMES, type Shot } from '@studio/shared';
import type { Db } from '../db/index.js';
import { getProject } from '../store/projects.js';
import { planText } from '../store/cardfit.js';
import { joinedSides } from '../store/joins.js';
import { guideShot } from '../store/promptguide.js';

/**
 * A shot's prompt for someone working on another shot. Tags count each shot's own pictures and
 * voices, so <Subject 1> there is often someone else here: its tags become names.
 */
export function promptWords(db: Db, s: Shot): string {
  const g = guideShot(db, s);
  return (s.prompt_sections?.description ?? '').replace(
    /<(Subject|Audio)\s+(\d+)>/gi,
    (_, kind: string, n: string) =>
      (kind.toLowerCase() === 'audio' ? g.voices : g.pictures)[Number(n) - 1]?.name ??
      'the subject',
  );
}

/** What a neighbouring shot says, for the prompt writer. In one take, how it is planned too. */
export function aboutShot(db: Db, s: Shot, joined = false): string {
  const prompt = promptWords(db, s);
  const plan = joined ? planText(s) : '';
  return `${s.code}, ${s.title}: ${s.description}${prompt ? `\nIts prompt says: ${prompt}` : ''}${plan ? `\nIts shot card says:\n${plan}` : ''}`;
}

/**
 * The shots on either side of a normal cut, so hands, sides, direction and light carry over.
 * A shot this one is made onto is left out: joinBrief covers it, frames and all. One that carries
 * on from this shot remakes its last frames, so nothing may happen in those. One that leads into
 * this shot holds its first frames, so those can't open on anything new either.
 */
export function cutBrief(db: Db, shot: Shot): string | undefined {
  const { shots } = getProject(db, shot.project_id);
  const at = shots.findIndex((s) => s.id === shot.id);
  if (at < 0) return undefined;
  const { after, before } = joinedSides(db, shot);
  const led = shot.join?.kind === 'led_into' ? shots[at - 1] : undefined;
  const prev = after || led ? undefined : shots[at - 1];
  const later = before ? undefined : shots[at + 1];
  const carried = later?.join?.kind === 'continues' ? later : undefined;
  const next = carried ? undefined : later;
  const opening =
    led &&
    `${led.code} runs into the start of ${shot.code} in one take, and ends on the first ${(JOIN_FRAMES / FILM_FPS).toFixed(1)} seconds of ${shot.code}. Open [Shot 1] in the view that ${led.code} arrives at, with its movement already under way. No new action or spoken line starts in the first second, and the place is never introduced again.

What comes before is ${aboutShot(db, led, true)}`;
  const ending =
    carried &&
    `${carried.code} carries on from the end of ${shot.code} in one take, and makes the last ${(TAIL_FRAMES / FILM_FPS).toFixed(1)} seconds of ${shot.code} again. Finish every action and spoken line of ${shot.code} at least a second before the end. After that only the movement already under way goes on, in the same view: nothing new starts, and the camera doesn't change its move. This takes the place of the held pose at the end.

What comes next is ${aboutShot(db, carried, true)}

End in a view that ${carried.code} can go on from without a cut. Leave its action to it.`;
  const inTake = [opening, ending].filter(Boolean).join('\n\n') || undefined;
  if (!prev && !next) return inTake;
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
  if (inTake) text.push(inTake);
  return text.join('\n\n');
}
