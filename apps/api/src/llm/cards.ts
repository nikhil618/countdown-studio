import { z } from 'zod';
import {
  SCENE_CARD_FIELDS,
  SHOT_CARD_FIELDS,
  cardOrNull,
  cardText,
  nameList,
  takeSides,
  type DraftCardsResult,
  type Shot,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { badRequest } from '../lib/http.js';
import { saveSceneCard, sceneCard } from '../store/cards.js';
import { clothesToSettle, looksText } from '../store/looks.js';
import { H3 } from '../store/jobs.js';
import { STYLE_WORDS, promptStyle } from '../store/clipstyle.js';
import { getProject } from '../store/projects.js';
import { planText } from '../store/cardfit.js';
import { heldTakes } from '../store/joins.js';
import { markCardFit, patchShot } from '../store/shots.js';
import { promptWords } from './cutbrief.js';
import { guard, structured, type Deps } from './jobs.js';
import { joinPictures } from './joinbrief.js';

const ACTED = `- "Shows", "Hides" and "Slips" are for you, not for H3. Turn them into what a camera sees: the voice, the eyes, the hands, the breath. Never name the hidden feeling or explain it.
- Never write how the shot starts or ends as a list. Write it as where people and things are.`;

/** The cards of a shot, for the prompt writer. Undefined when there are none. */
export function cardBrief(db: Db, shot: Shot): string | undefined {
  const all = getProject(db, shot.project_id).shots;
  const { prev, next } = takeSides(
    all,
    all.findIndex((s) => s.id === shot.id),
  );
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
  if (shot.card && shot.card_stale)
    text.push(
      `- ${shot.card_stale} Take what happens, the lines and the acting from the shot card. Where its framing, start or end doesn't fit the shots beside ${shot.code}, those shots win.`,
    );
  if (shot.card && (prev || next))
    text.push(
      `- ${shot.code} is part of one unbroken take with ${nameList([prev, next].flatMap((s) => (s ? [s.code] : [])))}. The card's framing is the view inside that take, never a cut to a new one.${prev ? ` Open in the view that ${prev.code} ends on.` : ''}`,
    );
  if (shot.card && promptStyle(db, shot) !== 'take')
    text.push(
      `- The card's framing lists the views in order, and its action the step in each. Keep that order: one view, one step.
${ACTED}`,
    );
  else if (shot.card)
    text.push(
      `- Right after [Shot 1], the first sentence gives the framing: the shot size, the angle, who is on which half of the frame and which way they face. The camera sentence says that this shot size and the faces in it stay in frame to the end.
- Then the action, in the order of the card. One step per sentence, each written once. A prop is where the card puts it before the next line is spoken, and each line is followed by lips closing.
${ACTED}
- Write detailed_description in about 120 to 220 words. This replaces the length given above. Every sentence that isn't on the cards, in the light or in the action makes H3 follow the rest less closely. With a storyboard, use as many words as its panels need.`,
    );
  return text.join('\n\n');
}

const said = z.string();
const Draft = z.object({
  clothes: z.array(z.object({ character: said, story_says: said })),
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
      seconds: z.number(),
    }),
  ),
  left_out: z.array(said),
});

/** A length this many seconds off the shot's own is worth changing. */
const LENGTH_OFF = 2;

/** Keeps a model's words inside what a card field holds. */
const fit = <T extends Record<string, string>>(card: T) =>
  Object.fromEntries(Object.entries(card).map(([k, v]) => [k, v.trim().slice(0, 1500)])) as T;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function aboutShot(s: Shot, keep: boolean): string {
  const refs = s.refs.map((r) => r.name).join(', ');
  return [
    `${s.code}, ${s.title}, ${s.duration_s} seconds, ${STYLE_WORDS[s.style]}${s.join ? ', in one unbroken take with the shot before' : ''}: ${s.description || '(no description)'}`,
    refs && `Its references: ${refs}.`,
    s.staging &&
      `Planned: the action is in ${s.staging.action_in}; the camera is in ${s.staging.camera_in}; the camera sees ${s.staging.camera_sees}`,
    keep && s.card && `Its card is written. Keep to it:\n${cardText(SHOT_CARD_FIELDS, s.card)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** How the card of a clip with cuts inside differs from that of a single take. */
const CLIP_RULES = `Some of these shots are one clip with timed cuts inside. Their cards differ like this:

- job: still one thing, told by the whole clip.
- framing: say how many hard cuts there are, then the shot size and angle of each view in order. A new size at every cut. Then who is on which side and which way they face, once, because it holds in every view. In an action clip the camera is handheld and shakes with the blows.
- action: one step for each view, in order, and in each what everyone in view does. Nobody waits for a turn. A blow and what it does to the other person are one step. A spoken line stays inside one view.
- starts, ends: in the middle of a movement, unless the moment is meant to be still.
- seconds: add up the views. About 1.2 seconds each in an action clip, with 4 to 6 views. About 2 to 4 seconds each in the others, with 2 to 4 views, and long enough for the line spoken in it.`;

/** The unbroken takes that some shots are part of, each as its shots in order. */
function takesOf(all: Shot[], some: Shot[]): Shot[][] {
  const out: Shot[][] = [];
  for (const s of all) {
    if (s.join && out.length) out.at(-1)!.push(s);
    else out.push([s]);
  }
  return out.filter((t) => t.length > 1 && t.some((s) => some.includes(s)));
}

/** How the parts of one unbroken take have to fit, and what is known of the ones that stay. */
function takeRules(db: Db, takes: Shot[][], todo: Shot[]): string {
  const about = (s: Shot, beside: boolean) => {
    if (todo.includes(s) || !beside) return '';
    const plan = planText(s);
    const words = s.cut_job_id ? promptWords(db, s) : '';
    return [
      `${s.code}, ${s.title}, ${s.duration_s} seconds: ${s.description || '(no description)'}`,
      plan && `Its card says:\n${plan}`,
      words && `Its take is filmed, from this prompt: ${words}`,
    ]
      .filter(Boolean)
      .join('\n');
  };
  const lists = takes.map((t) => {
    const near = t.map((s, i) =>
      about(
        s,
        [t[i - 1], t[i + 1]].some((x) => x && todo.includes(x)),
      ),
    );
    return [
      `${nameList(t.map((s) => s.code))} play as one unbroken camera take, cut into parts only because the model can't make it in one go.`,
      ...near.filter(Boolean),
    ].join('\n\n');
  });
  return `${lists.join('\n\n')}

Inside an unbroken take there are no cuts, so its cards have to fit like this:

- Plan the whole take first: one camera path and one line of action, shared out over its parts in order. Each step and each spoken line belongs to one part only.
- framing: a later part opens in exactly the view the part before it ends in: the same shot size, angle and sides of the frame. Start its framing with that view, then say how the same camera move goes on. It never opens on a new shot size, and any change of view is one the camera reaches by moving.
- starts: the same moment as the ends of the part before it. Say it the same way: hands, props, places, and what is already moving.
- ends: a part that another carries on from ends in the middle of the movement, without a final pose. Its last step and last line are over a second before its end. Say the view, who is where, and what is still moving, so the next part can start there.
- A part that is already filmed can't change. Where pictures show the end or start of its take, they win over its card and its prompt.
- Every other shot is a normal cut and keeps a framing of its own.`;
}

/**
 * Drafts the cards of one scene from the story and its shots, and saves them. Cards that are
 * there stay unless `replace` is set, and a card edited while the model was writing always stays.
 * `only` rewrites only those shots' cards, to go with the shots they are one take with.
 * `alone` writes the missing card of that one shot and leaves the rest of the scene as it is.
 */
export const draftCards = (
  deps: Deps,
  projectId: string,
  part: string,
  replace: boolean,
  only?: string[],
  alone?: string,
): Promise<DraftCardsResult> =>
  guard(async () => {
    const { shots, parts } = getProject(deps.db, projectId);
    const mine = shots.filter((s) => s.part === part);
    if (!mine.length) throw badRequest({ code: 'NO_SHOTS', message: 'This scene has no shots.' });
    const had = sceneCard(deps.db, projectId, part);
    const todo = mine.filter((s) =>
      alone ? s.id === alone && !s.card : only ? only.includes(s.id) : replace || !s.card,
    );
    if (only && !todo.length)
      throw badRequest({ code: 'NO_SHOTS', message: 'These shots are not in this scene.' });
    if (!todo.length && (alone || (had && !replace && !only)))
      return { shots: [], scene: false, left_out: [], lengths: [], clothes: [] };
    // Clothes are settled first, or each shot would make up its own.
    const stop = (told?: z.infer<typeof Draft>['clothes']) => {
      const clothes = only ? [] : clothesToSettle(deps.db, projectId, part, mine, told);
      return clothes.length
        ? { shots: [], scene: false, left_out: [], lengths: [], clothes }
        : undefined;
    };
    const unsettled = stop();
    if (unsettled) return unsettled;
    const first = shots.indexOf(mine[0]!);
    const last = shots.indexOf(mine.at(-1)!);
    const before = shots[first - 1];
    const after = shots[last + 1];
    const keep = !!only || !replace;
    const keeps = (s: Shot) => keep && !todo.includes(s);
    const takes = takesOf(shots, todo);
    const prior = before && parts.find((p) => p.title === before.part)?.card;
    const ask = [
      `Write the cards for the scene "${part || 'the whole film'}".`,
      before &&
        `Just before it: ${aboutShot(before, true)}${prior?.ends ? `\nThat scene ends with: ${prior.ends}` : ''}`,
      `Its shots:\n\n${mine.map((s) => aboutShot(s, keeps(s))).join('\n\n')}`,
      looksText(deps.db, projectId, part),
      after && `Just after it: ${aboutShot(after, true)}`,
      todo.some((s) => s.style !== 'take') && CLIP_RULES,
      takes.length > 0 && takeRules(deps.db, takes, todo),
      only &&
        `The filmmaker changed how these shots join, and wants their cards to follow:\n\n${todo
          .map((s) =>
            [
              `${s.code}: ${s.card_stale ?? 'Make this card fit the shots beside it.'}`,
              s.card && `The card so far:\n${cardText(SHOT_CARD_FIELDS, s.card)}`,
            ]
              .filter(Boolean)
              .join('\n'),
          )
          .join(
            '\n\n',
          )}\n\nKeep each card's job, spoken lines, acting and wording wherever they still fit. Change the framing, the start, the end and any step that doesn't.`,
      keep &&
        had &&
        `The scene card is written. Return it as it is and keep every shot card to it:\n${cardText(SCENE_CARD_FIELDS, had)}`,
      todo.length
        ? `Write shot cards for: ${todo.map((s) => s.code).join(', ')}. Put the code in "shot".`
        : 'Every shot card is written. Write only the scene card, and leave "shots" empty.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const pictures = [];
    for (const s of todo) {
      try {
        const held = heldTakes(deps.db, s);
        if (held) pictures.push(...(await joinPictures(deps.db, s, held)));
      } catch {
        // No take to look at yet: the cards and the descriptions have to do.
      }
    }
    const write = (content: Parameters<typeof structured>[1]['ask']) =>
      structured(deps, { purpose: 'scene_cards', projectId, ask: content, schema: Draft });
    let out: z.infer<typeof Draft>;
    if (pictures.length) {
      try {
        out = await write([{ type: 'text', text: ask }, ...pictures] as unknown as Parameters<
          typeof write
        >[0]);
      } catch (e) {
        // Not every model takes pictures.
        if (![400, 404, 415, 422].includes((e as { status?: number })?.status ?? 0)) throw e;
        out = await write(ask);
      }
    } else out = await write(ask);

    const asked = out.clothes.length ? stop(out.clothes) : undefined;
    if (asked) return asked;

    // The filmmaker may have worked on the scene in the meantime.
    const now = getProject(deps.db, projectId).shots;
    const done: Shot[] = [];
    let scene = false;
    deps.db.transaction((tx) => {
      const db = tx as unknown as Db;
      const card = cardOrNull(fit(out.scene));
      if (
        card &&
        !only &&
        !alone &&
        (replace || !had) &&
        same(sceneCard(db, projectId, part), had)
      ) {
        saveSceneCard(db, projectId, part, card);
        scene = true;
      }
      for (const was of todo) {
        const found = out.shots.find((c) => c.shot.trim().split(/[\s,]/)[0] === was.code);
        const s = now.find((x) => x.id === was.id);
        if (!found || !s || s.part !== part || !same(s.card, was.card)) continue;
        const { shot: _code, seconds: _seconds, ...fields } = found;
        const mineNow = cardOrNull(fit(fields));
        if (!mineNow) continue;
        patchShot(db, s.id, { expected_revision: s.revision, card: mineNow });
        done.push(s);
      }
      // Once all are saved, because each fits the cards beside it. One written next to a card or
      // a join that changed meanwhile isn't known to fit.
      const saved = getProject(db, projectId).shots;
      const beside = (all: Shot[], id: string) => {
        const { prev, next } = takeSides(
          all,
          all.findIndex((x) => x.id === id),
        );
        return [prev, next].map((x) => x && [x.id, done.some((d) => d.id === x.id) || x.card]);
      };
      for (const s of done) markCardFit(db, s.id, same(beside(shots, s.id), beside(saved, s.id)));
    });
    return {
      shots: done.map((s) => s.code),
      scene,
      left_out: out.left_out.map((x) => x.trim()).filter(Boolean),
      clothes: [],
      lengths: done.flatMap((s) => {
        const n = out.shots.find((c) => c.shot.trim().split(/[\s,]/)[0] === s.code)!.seconds;
        const seconds = Math.min(H3.maxS, Math.max(H3.minS, Math.ceil(n)));
        return n > 0 && Math.abs(seconds - s.duration_s) >= LENGTH_OFF
          ? [{ shot: s.code, seconds }]
          : [];
      }),
    };
  });
