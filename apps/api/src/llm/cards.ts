import { z } from 'zod';
import {
  SCENE_CARD_FIELDS,
  SHOT_CARD_FIELDS,
  cardOrNull,
  cardText,
  type DraftCardsResult,
  type Shot,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { badRequest } from '../lib/http.js';
import { saveSceneCard, sceneCard } from '../store/cards.js';
import { getProject } from '../store/projects.js';
import { patchShot } from '../store/shots.js';
import { guard, structured, type Deps } from './jobs.js';

/** The cards of a shot, for the prompt writer. Undefined when there are none. */
export function cardBrief(db: Db, shot: Shot): string | undefined {
  const scene = sceneCard(db, shot.project_id, shot.part);
  if (!scene && !shot.card) return undefined;
  const text = [
    `The filmmaker settled how ${shot.code} is directed on the cards below. Follow them. Where they differ from the shot's description, the shots beside it or your own idea of the shot, the cards win. A blockout, a storyboard or shared frames given further down still decide the camera.`,
  ];
  if (scene)
    text.push(
      `The scene card, true for every shot of this scene:\n${cardText(SCENE_CARD_FIELDS, scene)}`,
    );
  if (shot.card)
    text.push(`The shot card of ${shot.code}:\n${cardText(SHOT_CARD_FIELDS, shot.card)}`);
  text.push(
    `- Take from the scene card only what this shot's frame holds: the sides, the light, the sounds. Leave out people and events of other shots.`,
  );
  if (shot.card)
    text.push(
      `- Right after [Shot 1], the first sentence gives the framing: the shot size, the angle, who is on which half of the frame and which way they face. The camera sentence says that this shot size and the faces in it stay in frame to the end.
- Then the action, in the order of the card. One step per sentence, each written once. A prop is where the card puts it before the next line is spoken, and each line is followed by lips closing.
- "Shows", "Hides" and "Slips" are for you, not for H3. Turn them into what a camera sees: the voice, the eyes, the hands, the breath. Never name the hidden feeling or explain it.
- Never write how the shot starts or ends as a list. Write it as where people and things are.
- Write detailed_description in about 120 to 220 words. This replaces the length given above. Every sentence that isn't on the cards, in the light or in the action makes H3 follow the rest less closely. With a storyboard, use as many words as its panels need.`,
    );
  return text.join('\n\n');
}

const said = z.string();
const Draft = z.object({
  scene: z.object({
    turn: said,
    people: said,
    camera: said,
    light: said,
    sound: said,
    starts: said,
    ends: said,
  }),
  shots: z.array(
    z.object({
      shot: said,
      job: said,
      framing: said,
      action: said,
      starts: said,
      ends: said,
      shows: said,
      hides: said,
      slips: said,
    }),
  ),
  left_out: z.array(said),
});

/** Keeps a model's words inside what a card field holds. */
const fit = <T extends Record<string, string>>(card: T) =>
  Object.fromEntries(Object.entries(card).map(([k, v]) => [k, v.trim().slice(0, 1500)])) as T;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function aboutShot(s: Shot, keep: boolean): string {
  const refs = s.refs.map((r) => r.name).join(', ');
  return [
    `${s.code}, ${s.title}, ${s.duration_s} seconds${s.join ? ', one unbroken take with the shot before' : ''}: ${s.description || '(no description)'}`,
    refs && `Its references: ${refs}.`,
    s.staging &&
      `Planned: the action is in ${s.staging.action_in}; the camera is in ${s.staging.camera_in}; the camera sees ${s.staging.camera_sees}`,
    keep && s.card && `Its card is written. Keep to it:\n${cardText(SHOT_CARD_FIELDS, s.card)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Drafts the cards of one scene from the story and its shots, and saves them. Cards that are
 * there stay unless `replace` is set, and a card edited while the model was writing always stays.
 */
export const draftCards = (
  deps: Deps,
  projectId: string,
  part: string,
  replace: boolean,
): Promise<DraftCardsResult> =>
  guard(async () => {
    const { shots, parts } = getProject(deps.db, projectId);
    const mine = shots.filter((s) => s.part === part);
    if (!mine.length) throw badRequest({ code: 'NO_SHOTS', message: 'This scene has no shots.' });
    const had = sceneCard(deps.db, projectId, part);
    const todo = mine.filter((s) => replace || !s.card);
    if (!todo.length && had && !replace) return { shots: [], scene: false, left_out: [] };
    const first = shots.indexOf(mine[0]!);
    const last = shots.indexOf(mine.at(-1)!);
    const before = shots[first - 1];
    const after = shots[last + 1];
    const prior = before && parts.find((p) => p.title === before.part)?.card;
    const ask = [
      `Write the cards for the scene "${part || 'the whole film'}".`,
      before &&
        `Just before it: ${aboutShot(before, true)}${prior?.ends ? `\nThat scene ends with: ${prior.ends}` : ''}`,
      `Its shots:\n\n${mine.map((s) => aboutShot(s, !replace)).join('\n\n')}`,
      after && `Just after it: ${aboutShot(after, true)}`,
      !replace &&
        had &&
        `The scene card is written. Return it as it is and keep every shot card to it:\n${cardText(SCENE_CARD_FIELDS, had)}`,
      todo.length
        ? `Write shot cards for: ${todo.map((s) => s.code).join(', ')}. Put the code in "shot".`
        : 'Every shot card is written. Write only the scene card, and leave "shots" empty.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const out = await structured(deps, {
      purpose: 'scene_cards',
      projectId,
      ask,
      schema: Draft,
    });

    // The filmmaker may have worked on the scene in the meantime.
    const now = getProject(deps.db, projectId).shots;
    const done: string[] = [];
    let scene = false;
    deps.db.transaction((tx) => {
      const db = tx as unknown as Db;
      const card = cardOrNull(fit(out.scene));
      if (card && (replace || !had) && same(sceneCard(db, projectId, part), had)) {
        saveSceneCard(db, projectId, part, card);
        scene = true;
      }
      for (const was of todo) {
        const found = out.shots.find((c) => c.shot.trim().split(/[\s,]/)[0] === was.code);
        const s = now.find((x) => x.id === was.id);
        if (!found || !s || s.part !== part || !same(s.card, was.card)) continue;
        const { shot: _code, ...fields } = found;
        const mineNow = cardOrNull(fit(fields));
        if (!mineNow) continue;
        patchShot(db, s.id, { expected_revision: s.revision, card: mineNow });
        done.push(s.code);
      }
    });
    return { shots: done, scene, left_out: out.left_out.map((x) => x.trim()).filter(Boolean) };
  });
