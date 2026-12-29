import { H3_SECTIONS, VIEW_SECONDS, studioSections, type Shot } from '@studio/shared';
import type { Db } from '../db/index.js';
import { promptStyle } from '../store/clipstyle.js';
import { heldSeconds } from '../store/joins.js';
import { guideShot } from '../store/promptguide.js';

const MAX_CHARS = 7000;
/** What the summary, retention, sound, music and headings usually take up. */
const OTHER_CHARS = 1000;
const RETENTION_CHARS = 210;

/**
 * How to write a clip with timed cuts inside, for the prompt writer. The pattern comes from the
 * sewer fight of Episode 01. Undefined for one take, which the writer's own rules cover.
 */
export function styleBrief(db: Db, shot: Shot): string | undefined {
  const style = promptStyle(db, shot);
  if (style === 'take') return undefined;
  const action = style === 'action';
  const g = guideShot(db, shot);
  const held = heldSeconds(db, shot);
  const length = shot.duration_s + held.start_s + held.end_s;
  const views = action
    ? Math.min(6, Math.max(3, Math.round(length / 1.3)))
    : Math.min(4, Math.max(2, Math.round(length / 3)));
  const room =
    MAX_CHARS -
    studioSections(g).subjects.length -
    OTHER_CHARS -
    RETENTION_CHARS * (g.pictures.length + g.voices.length) -
    H3_SECTIONS.reduce((n, s) => n + s.header.length + 4, 0);
  const chars = Math.max(900, Math.min(4200, Math.floor(room / 100) * 100));
  const longest = VIEW_SECONDS[action ? 'action' : 'cuts'].max;
  const joined = held.start_s || held.end_s;
  return [
    `${shot.code} is one clip with timed hard cuts inside it. These rules replace the ones above that ask for one continuous take, for [Shot 1] only, for no time stamps, for a held pose at the end and for a description of 350 to 500 words.`,
    `- Write about ${views} views, [Shot 1] to [Shot ${views}], over ${Math.round(length * 10) / 10} seconds. ${action ? 'Each lasts about 1.2 seconds, and the last can run to 2.' : 'Each lasts about 2 to 4 seconds. A spoken line starts and ends inside one view.'} No view runs longer than ${longest} seconds: add a cut to another shot size inside a longer one. If the shot or its card sets its views, keep those, in that order.
- [Shot 1] has no time. Every later view opens with its own time, exactly like "[Shot 2] At 00:01.300, the camera cuts to a medium close-up at shoulder height." The times count from the start of the clip and only go up.
- Before [Shot 1], write the style in one or two sentences${action ? ': a fight or an action scene "at raw real-time speed, cut fast with hard cuts, filmed on a handheld camera", with natural motion blur' : ', and say it is cut with hard cuts'}. Then say what holds in every view: the place by its tag, who is on the left facing right and who is on the right facing left, and that the camera stays on the same side of them. Add what must not change, like a zipped hoodie or a pipe that never leaves the fists.
- Each view names its shot size and where the camera is, then what everyone in it does. Change the shot size at every cut.
- Everyone in view is moving or reacting in every view. ${action ? 'Write both bodies: the blow, and at the same moment what it does to the other one. Use the whole body, like hips and shoulders turning, legs buckling, spray flying. Nobody waits, winds up or stands and watches.' : 'While one speaks, say what the others do with their hands, eyes and breath. Nobody waits for a turn.'}
- A view picks up the movement of the one before it a moment later. Someone who was falling is still falling. Say where a held thing is whenever it is in view.
- ${action ? 'The camera is handheld and answers the action: it shakes, jerks or whips with the blow. The last view ends with both still moving.' : 'Give each view one small camera move in H3’s words, or a static shot. The clip ends while something still moves, unless the moment is meant to be still.'}
- In retention, say for each reference which views it is in, like "<Subject 2> (appears in [Shot 1], [Shot 3])", or "(appears in all shots)". Say that there is one of each person in each view.
- In the summary, say how many cuts there are, like "In ${views} ${action ? 'fast ' : ''}cuts, ...".
- Keep the description under ${chars.toLocaleString('en-US')} characters, so the whole prompt fits in ${MAX_CHARS.toLocaleString('en-US')}. When it doesn't fit, use fewer words in a view, never a vaguer action.`,
    joined &&
      `- Frames shared with another shot are part of this clip. Where the rules for them speak of the opening, they mean [Shot 1], and where they speak of the end, they mean the last view. No cut comes in the first ${held.start_s.toFixed(1)} or the last ${held.end_s.toFixed(1)} seconds.`,
  ]
    .filter(Boolean)
    .join('\n');
}
