import { eq } from 'drizzle-orm';
import type { ProjectPattern, Shot, ShotStyle } from '@studio/shared';
import type { Db } from '../db/index.js';
import { shots } from '../db/schema.js';
import type { ComfyGraph } from '../comfy/graph.js';
import { guideRow } from './blockouts.js';
import { loadWorkflow, shotWorkflowId } from './workflows.js';

/**
 * The style a shot's prompt is written and checked for. A blockout or a storyboard settles one
 * camera for the whole clip, so a shot that follows one has no cuts inside.
 */
export function promptStyle(db: Db, shot: Shot): ShotStyle {
  if (shot.style === 'take') return 'take';
  const board = db
    .select({ b: shots.storyboard })
    .from(shots)
    .where(eq(shots.id, shot.id))
    .get()?.b;
  return board || guideRow(db, shot.id)?.status === 'ready' ? 'take' : shot.style;
}

/** The word that switches on the Combat LoRA's motion. */
const COMBAT_TRIGGER = 'prfight2';

/** The word a workflow's action LoRA listens for, or nothing when it loads none we know. */
export const actionTrigger = (graph: ComfyGraph): string =>
  Object.values(graph).some((n) =>
    Object.values(n.inputs).some((v) => typeof v === 'string' && /combat.*\.safetensors$/i.test(v)),
  )
    ? COMBAT_TRIGGER
    : '';

/** Opens an action shot's prompt with the word its workflow's LoRA listens for. */
export function withTrigger(
  db: Db,
  shot: Shot,
  sections: Record<string, string>,
): Record<string, string> {
  if (shot.style !== 'action') return sections;
  const id = shotWorkflowId(db, shot);
  const word = id && actionTrigger(loadWorkflow(db, id).graph);
  const d = sections.description?.trim();
  if (!word || !d || d.toLowerCase().includes(word)) return sections;
  return { ...sections, description: `${word}. ${d}` };
}

/** How the Director breaks the story up, by the project's pattern. */
export const PATTERN_RULES: Record<ProjectPattern, string> = {
  takes: `- Break the story into shots of 4 to 15 seconds, one clear action beat each. Keep dialogue near 2.2 to 2.5 words a second, so a 15-second shot holds about 30 spoken words.
- Take a shot's length from what happens in it: about 2 seconds for each physical step, the time its line takes, and a second for the pause after. Most shots need 4 to 7 seconds. Never start from a round number and fill it.
- Give each shot one job, the one thing the audience learns or feels. A second job is a second shot. Every line and event of the scene belongs to a shot, in the story's order.
- Every shot has the style take, one unbroken camera take, unless the filmmaker asks for another.`,
  cuts: `- Break the story into clips, not single views. Each shot in the studio is one clip of 4 to 15 seconds that plays a whole stretch of the story, with a few timed hard cuts inside it. H3 draws the people, the place and the light once for the clip, so they stay the same across its cuts.
- A clip holds what happens in one place, in one stretch of time, between the same people, up to the moment something turns. Start a new clip when the place, the time or the people change, when the story turns, or when it would need more than 5 pictures. Never cut one exchange or one blow and its answer into two clips.
- Give every clip one of three styles:
  - action: bodies move fast, as in a fight, a chase, a fall or an escape. 5 to 8 seconds, with a cut about every 1.2 seconds, so 4 to 6 views. It is rendered with the action workflow and its LoRA.
  - cuts: everything else with something going on, like talk, a search or a reaction. 6 to 10 seconds, with a cut about every 2 to 4 seconds, so 2 to 4 views. A spoken line stays inside one view.
  - take: one unbroken view, for a slow and quiet moment that needs no cut, like the stillness after a fight. 4 to 6 seconds. Use it on purpose, not often.
- In a clip's description, write what happens in each view in order, one line for each: what the camera is on, and what everyone in view does there. Everyone in view is doing something in every view. Nobody waits for a turn, and a blow or a line gets its answer at once.
- Everyone keeps to one side of the frame for the whole clip. Say who is on the left and who is on the right.
- Take a clip's length from its views, never from a round number. Keep dialogue near 2.2 to 2.5 words a second. Give each clip one job, the one thing the audience learns or feels. Every line and event of the scene belongs to a clip, in the story's order.
- Clips meet at a hard cut. Start each one in the middle of its first movement, and end it while something still moves, unless the moment is meant to be still.`,
};

/** One line on how a shot is made, for the models that plan it. */
export const STYLE_WORDS: Record<ShotStyle, string> = {
  take: 'one take, no cuts inside',
  cuts: 'a clip with timed cuts inside, a new view about every 2 to 4 seconds',
  action: 'an action clip with quick cuts inside, a new view about every 1.2 seconds',
};
