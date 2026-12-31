import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import {
  LLM_SECTIONS,
  clipViews,
  ShotStyle,
  REWRITE_CODES,
  forRewrite,
  SCENE_CARD_FIELDS,
  SHOT_CARD_FIELDS,
  assetNamed,
  cardText,
  describeIssues,
  isOldLayout,
  joinPromptSections,
  nameList,
  studioSections,
  voiceWarning,
  wrongPlaces,
  LOOK_NAME,
  refLabel,
  type AssetNeed,
  type GuideCheck,
  type Shot,
  type ShotMaterialsBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { getProject, projectAssetList } from '../store/projects.js';
import { createShots, getShot, patchShot, setMaterials, shotDtos } from '../store/shots.js';
import { stageShots } from '../store/batches.js';
import { systemPrompt } from '../store/prompts.js';
import { projectPlaces } from '../store/places.js';
import { joinedSides, setJoin, unpromptedJoins } from '../store/joins.js';
import { castWithoutPicture } from '../store/cast.js';
import { addVoices, lackingVoice } from '../store/voices.js';
import { checkShotPrompt, guideShot } from '../store/promptguide.js';
import { askText, clothesBrief, clothesToSettle, lookFor } from '../store/looks.js';
import { sceneCard } from '../store/cards.js';
import { promptStyle, withTrigger } from '../store/clipstyle.js';
import { openSuggestions, shotsReady } from '../store/ready.js';
import { callModel, describeLlmError, textOf, type CallContext } from './call.js';
import { cardBrief, draftCards } from './cards.js';
import { cutBrief } from './cutbrief.js';
import { styleBrief } from './stylebrief.js';
import { guideBrief } from '../store/blockouts.js';
import { joinBrief } from './joinbrief.js';
import { boardBrief } from './storyboard.js';
import { PlacesBusy, planShot } from './places.js';
import { createProposal, savePrompt, type NewProposal } from './proposals.js';

/** What a tool needs from the turn it runs in. */
export type ToolEnv = {
  db: Db;
  projectId: string;
  turnId: string;
  toolUseId: string;
  /** In a shot's own chat, the only shot the tools may change. */
  onlyShotId?: string | null;
  /** Already asked for in this turn, so the filmmaker has a build button for each. */
  asked?: AssetNeed[];
  /** Shots added in this turn. They are the Director's own, so it may still change their length. */
  added?: Set<string>;
  call: Omit<CallContext, 'purpose' | 'promptVersion' | 'onText'>;
  kick: () => void;
  onProposal: (p: ReturnType<typeof createProposal>) => void;
  onShotsChanged: () => void;
};

export class ToolError extends Error {}

type ToolOut = { result: string; label: string; needs?: AssetNeed[]; checked?: string[] };

type ToolDef<S extends z.ZodType> = {
  name: string;
  description: string;
  input: S;
  /** A short line for the step list, like "Added 3 shots". */
  run: (env: ToolEnv, input: z.infer<S>) => Promise<ToolOut>;
};
const tool = <S extends z.ZodType>(d: ToolDef<S>) => d as unknown as ToolDef<z.ZodType>;

const ShotCode = z.string().min(1).describe('The shot code, like S2-C3');
const Names = z.array(z.string()).max(12);

// ---------- Helpers ----------

function findShot(db: Db, projectId: string, code: string): Shot {
  const all = shotDtos(db, projectId);
  const c = code.trim().toLowerCase();
  const s = all.find((x) => x.code.toLowerCase() === c || x.id === code.trim());
  if (!s) {
    throw new ToolError(
      `No shot ${code}. Shots: ${all.map((x) => x.code).join(', ') || 'none yet'}.`,
    );
  }
  return s;
}

function resolveRefs(db: Db, projectId: string, pictures: string[], voices: string[]) {
  const assets = projectAssetList(db, projectId).filter((x) => x.kind !== 'music');
  const named = (name: string, voice: boolean) =>
    assetNamed(
      assets.filter((x) => (x.kind === 'voice') === voice),
      name,
    );
  /** "Kai (Dry clothes)": one of an asset's other pictures. "Kai (Look)" is the usual one. */
  const picked = (label: string) => {
    const [, name, view] = /^(.+?)\s*\(([^()]+)\)$/.exec(label.trim()) ?? [];
    const a = name && view ? named(name, false) : undefined;
    if (!a) return undefined;
    const same = (x: string) => x.trim().toLowerCase() === view!.trim().toLowerCase();
    const v = a.views.find((x) => same(x.name));
    if (!v && !same(LOOK_NAME))
      throw new ToolError(
        `${a.name} has no picture called ${view}. It has: ${a.views.map((x) => x.name).join(', ') || 'only the usual one'}.`,
      );
    return { asset_id: a.asset_id, role: 'picture' as const, picture: v?.name ?? '' };
  };
  const find = (name: string, voice: boolean): ShotMaterialsBody['refs'][number] => {
    const other = voice || named(name, false) ? undefined : picked(name);
    if (other) return other;
    // "June Mercer" as a voice means the voice she has.
    const own = voice ? named(name, false)?.voice_id : null;
    const a = named(name, voice) ?? (own && assets.find((x) => x.asset_id === own));
    if (!a) {
      const have = assets.filter((x) => (x.kind === 'voice') === voice).map((x) => x.name);
      throw new ToolError(
        `${name} is not a ${voice ? 'voice' : 'character, place or prop'} in this project. ` +
          `Available: ${have.join(', ') || 'none'}. Call request_assets so the filmmaker can build it first.`,
      );
    }
    return { asset_id: a.asset_id, role: voice ? ('voice' as const) : ('picture' as const) };
  };
  if (pictures.length > 9) throw new ToolError('H3 takes at most 9 pictures.');
  if (voices.length > 3) throw new ToolError('H3 takes at most 3 voices.');
  if (voices.length && !pictures.length)
    throw new ToolError('A voice needs at least one picture ref.');
  return [...pictures.map((n) => find(n, false)), ...voices.map((n) => find(n, true))];
}

const refNames = (s: Shot) => ({
  pictures: s.refs.filter((r) => r.role === 'picture').map(refLabel),
  voices: s.refs.filter((r) => r.role === 'voice').map((r) => r.name),
});

/** Reminds the Director of the voices its characters have, when a shot speaks without them. */
function voiceAdvice(env: ToolEnv, s: Shot, text = s.description): string {
  const heard = lackingVoice(env.db, s).map((a) => a.name);
  if (heard.length)
    return ` ${nameList(heard)} ${heard.length === 1 ? 'is' : 'are'} heard in ${s.code}, so it needs the voice of ${nameList(heard)}. write_prompt adds it.`;
  if (!voiceWarning({ voices: [] }, text)) return '';
  const all = projectAssetList(env.db, env.projectId);
  const on = (id: string) => s.refs.some((r) => r.asset_id === id);
  const lacking = all.filter((a) => on(a.asset_id) && a.voice_id && !on(a.voice_id));
  if (!lacking.length) return '';
  const list = lacking.map(
    (a) => `${a.name} (${all.find((v) => v.asset_id === a.voice_id)?.name ?? 'their voice'})`,
  );
  return ` ${s.code} has a spoken line. If one of these speaks in it, suggest the refs with their voice too: ${list.join(', ')}.`;
}

/** The shot as it would be with these refs. */
const withRefs = (env: ToolEnv, s: Shot, refs: ReturnType<typeof resolveRefs>): Shot => {
  const all = projectAssetList(env.db, env.projectId);
  return {
    ...s,
    refs: refs.map((r) => {
      const a = all.find((x) => x.asset_id === r.asset_id)!;
      const picture =
        r.picture ??
        s.refs.find((x) => x.asset_id === r.asset_id)?.picture ??
        lookFor(env.db, env.projectId, s.part, r.asset_id);
      return {
        ...{ asset_id: r.asset_id, role: r.role, name: a.name, kind: a.kind },
        ...{ version: a.version, url: a.url },
        ...(picture && { picture }),
      };
    }),
  };
};

function describeShot(s: Shot) {
  const r = refNames(s);
  return [
    `${s.code} ${s.title} (${s.duration_s}s, style ${s.style}, ${s.status})${s.part ? ` part: ${s.part}` : ''}`,
    ...(s.join ? [`Join with the shot before: ${s.join.kind}. ${s.join.note}`] : []),
    `Description: ${s.description || '(none)'}`,
    s.staging
      ? `Plan: action in ${s.staging.action_in}; camera in ${s.staging.camera_in}; the camera sees ${s.staging.camera_sees}`
      : 'Plan: none yet, call plan_shot',
    ...(s.card ? [`Shot card, set by the filmmaker:\n${cardText(SHOT_CARD_FIELDS, s.card)}`] : []),
    ...(s.card_stale
      ? [
          `${s.card_stale} The filmmaker updates it under Cards on Direct. Until then its framing, start and end may be wrong.`,
        ]
      : []),
    `Pictures: ${r.pictures.join(', ') || '(none)'}`,
    `Voices: ${r.voices.join(', ') || '(none)'}`,
    `Prompt: ${s.prompt_sections ? joinPromptSections(s.prompt_sections) : '(not written)'}`,
  ].join('\n');
}

const needsPlan = (s: Shot) =>
  new ToolError(
    `Call plan_shot for ${s.code} first: say where the action is, where the camera is and what the camera sees.`,
  );

/** What to do about the place, once the shot is planned. */
function placeAdvice(s: Shot): string {
  const st = s.staging!;
  if (!st.places)
    return 'The place pictures could not be compared with the shot. Pick one only if it shows what the camera sees.';
  const fit = st.places.filter((p) => p.fits).map((p) => p.name);
  const not = st.places.filter((p) => !p.fits).map((p) => `${p.name} does not fit. ${p.why}`);
  return [
    fit.length
      ? `Use this place: ${fit.join(' or ')}.`
      : `No place in the project shows what the camera sees, so a new one has to be built that shows: ${st.camera_sees}`,
    ...not,
  ].join(' ');
}

/** Stops work that would use a place picture the shot's camera doesn't see. */
function refuseWrongPlace(s: Shot, next: string) {
  const wrong = wrongPlaces(s).map((p) => p.name);
  if (wrong.length)
    throw new ToolError(
      `${s.code} still has ${wrong.join(', ')}, which doesn't show what its camera sees. Suggest refs without it with set_refs, and ${next} after the filmmaker accepts. ${placeAdvice(s)}`,
    );
}

const propose = (env: ToolEnv, p: Omit<NewProposal, 'projectId' | 'turnId'>) => {
  const created = createProposal(env.db, { ...p, projectId: env.projectId, turnId: env.turnId });
  env.onProposal(created);
  return created;
};

const PromptOut = z.object(
  Object.fromEntries(LLM_SECTIONS.map((k) => [k, z.string()])) as Record<
    (typeof LLM_SECTIONS)[number],
    z.ZodString
  >,
);

export type WrittenPrompt = {
  sections: Record<string, string>;
  check: GuideCheck;
  /** True when the first try broke the guide and was written again. */
  rewritten: boolean;
};

/** How much is left to put right: a problem stops a render, so one weighs more than any warning. */
const faults = (c: GuideCheck) => {
  const { problems, warnings } = forRewrite(c);
  return problems.length * 100 + warnings.length;
};

/**
 * Writes a shot's H3 prompt in H3's reference layout. The studio writes subject_definitions
 * from the shot's refs; the model writes the summary, retention, description, sound and music.
 * If the model's part breaks the guide, it gets the list and one more try.
 */
export async function writePromptSections(
  env: Pick<ToolEnv, 'db' | 'projectId' | 'call'>,
  shot: Shot,
  notes: string,
): Promise<WrittenPrompt> {
  // Clothes are settled first, or this prompt would make up its own.
  const clothes = clothesToSettle(env.db, env.projectId, shot.part, [shot]);
  if (clothes.length) throw new ToolError(askText(clothes));
  const sys = systemPrompt(env.db, 'shot_prompt', {
    projectId: env.projectId,
    shotId: shot.id,
  });
  const schema = z.toJSONSchema(PromptOut) as Record<string, unknown>;
  delete schema.$schema;
  const studio = studioSections(guideShot(env.db, shot));
  // A change asked for in the chat keeps the rest of a current prompt as it is.
  const current =
    notes && shot.prompt_sections && !isOldLayout(shot.prompt_sections)
      ? joinPromptSections(shot.prompt_sections)
      : '';
  const joined = await joinBrief(env.db, shot);
  // Words written for a cut open on a view of their own, which the join has to replace.
  const forCut = !!joined && unpromptedJoins(env.db, shot).length > 0;
  // Words for one take in a clip with cuts, or the other way round.
  const otherStyle =
    !isOldLayout(shot.prompt_sections ?? {}) &&
    clipViews(shot.prompt_sections?.description ?? '').length > 1 !==
      (promptStyle(env.db, shot) !== 'take');
  const keep = joined
    ? 'Keep every other part word for word, unless it breaks the rules below for the shared frames.'
    : 'Keep every other part word for word.';
  const otherWay =
    promptStyle(env.db, shot) === 'take' ? 'with cuts inside' : 'as one take without cuts';
  const task =
    current && forCut
      ? `Write a new prompt for ${shot.code}. The old one below was written before this shot joined another in one take, so its views are wrong now. Take only what happens and the sounds from it, never its opening view, its framing or what it says of the place.\n\nNotes: ${notes}\n\nThe old prompt:\n${current}`
      : current && otherStyle
        ? `Write a new prompt for ${shot.code}. The old one below was written for a clip made another way: ${otherWay}. Take only what happens, the lines and the sounds from it.\n\nNotes: ${notes}\n\nThe old prompt:\n${current}`
        : current
          ? `Change the prompt for ${shot.code} as the notes say. ${keep}\n\nNotes: ${notes}\n\nThe prompt now:\n${current}`
          : `Write the prompt for ${shot.code}.${notes ? `\n\nNotes: ${notes}` : ''}`;
  const cuts = cutBrief(env.db, shot);
  // A small change stays small: the neighbours only guide what the notes touch.
  const only =
    current && !forCut && !otherStyle ? ' Change nothing for their sake beyond the notes.' : '';
  const blockout = guideBrief(env.db, shot);
  const cards = cardBrief(env.db, shot);
  const voiceless =
    !shot.refs.some((r) => r.role === 'voice') &&
    `${shot.code} has no voice file. Never write <Audio 1> or "audio reference" anywhere; describe how a line sounds in words.`;
  const unseen = nameList(castWithoutPicture(env.db, shot));
  const strangers =
    unseen &&
    `There is no reference picture of ${unseen} here, so H3 would make up a stranger. Whatever the cards say, keep ${unseen} out of the frame in every field, and never write "a woman", "a man" or "a figure" instead. Someone in the frame may look toward a place outside it.`;
  const ask = [
    task,
    styleBrief(env.db, shot),
    voiceless,
    cards,
    clothesBrief(shot),
    strangers,
    cuts && `${cuts}${only}`,
    blockout,
  ]
    .filter(Boolean)
    .join('\n\n');
  type Content = Anthropic.Beta.Messages.BetaUserMessageParam['content'];
  const board = await boardBrief(env.db, shot);
  let pictures = [...(joined?.pictures ?? []), ...(board?.pictures ?? [])];
  const text = [ask, joined?.text, board?.text].filter(Boolean).join('\n\n');
  const opening = (): Content =>
    pictures.length ? ([{ type: 'text', text }, ...pictures] as unknown as Content) : text;
  const once = async (messages: { role: 'user' | 'assistant'; content: Content }[]) => {
    const msg = await callModel(
      { ...env.call, purpose: 'shot_prompt', promptVersion: sys.version, shotId: shot.id },
      {
        max_tokens: 16000,
        system: sys.text,
        messages,
        output_config: { format: { type: 'json_schema', schema } },
      },
    );
    if (msg.stop_reason === 'refusal') throw new ToolError('The model declined to write it.');
    if (msg.stop_reason === 'max_tokens') throw new ToolError('The prompt was cut off.');
    const raw = textOf(msg) || '{}';
    const parsed = PromptOut.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new ToolError('The prompt came back in the wrong shape.');
    const sections = withTrigger(env.db, shot, { ...studio, ...parsed.data });
    return { raw, sections, check: checkShotPrompt(env.db, shot, sections) };
  };
  let first: Awaited<ReturnType<typeof once>>;
  try {
    first = await once([{ role: 'user', content: opening() }]);
  } catch (e) {
    // Not every model takes pictures; the words alone still say where the other shot stops.
    const refused = [400, 404, 415, 422].includes((e as { status?: number })?.status ?? 0);
    if (!pictures.length || !refused) throw e;
    pictures = [];
    first = await once([{ role: 'user', content: opening() }]);
  }
  if (!faults(first.check)) return { ...first, rewritten: false };
  const second = await once([
    { role: 'user', content: opening() },
    { role: 'assistant', content: first.raw },
    {
      role: 'user',
      content: `That breaks the studio's prompt guide:\n${describeIssues(forRewrite(first.check))}\n\nWrite all five fields again with these fixed. Change nothing else.`,
    },
  ]);
  // A rewrite that breaks more than the first try did is not the one to keep.
  const best = faults(second.check) > faults(first.check) ? first : second;
  return { ...best, rewritten: true };
}

/** A step-list suffix like " (fixed on a rewrite, 2 guide warnings)", or nothing when clean. */
function guideLabel(w: WrittenPrompt): string {
  const bits: string[] = [];
  if (w.rewritten) bits.push('fixed on a rewrite');
  const p = w.check.problems.length;
  const n = w.check.warnings.length;
  if (p) bits.push(`${p} guide problem${p === 1 ? '' : 's'}`);
  if (n) bits.push(`${n} guide warning${n === 1 ? '' : 's'}`);
  return bits.length ? ` (${bits.join(', ')})` : '';
}

/** A short note on what the guide found, for the step list and the Director. */
export function guideNote(w: WrittenPrompt): string {
  const { problems, warnings } = w.check;
  const parts: string[] = [];
  if (w.rewritten) parts.push('It broke the prompt guide on the first try and was written again.');
  if (problems.length)
    parts.push(
      `It still has ${problems.length} problem${problems.length === 1 ? '' : 's'} that will keep it out of a batch:\n${describeIssues({ problems, warnings: [] })}`,
    );
  if (warnings.length)
    parts.push(`Prompt guide warnings:\n${describeIssues({ problems: [], warnings })}`);
  return parts.length ? ` ${parts.join(' ')}` : ' It passes the prompt guide.';
}

/** In a shot's own chat, refuses a change to any other shot. */
function changeable(env: ToolEnv, code: string): Shot {
  const s = findShot(env.db, env.projectId, code);
  if (env.onlyShotId && s.id !== env.onlyShotId) {
    throw new ToolError(
      `This chat only works on ${getShot(env.db, env.onlyShotId).code}. Tell the filmmaker to open the chat of ${s.code}, or Whole film.`,
    );
  }
  return s;
}

/** Prompts written at the same time when a whole scene is asked for. */
const WRITERS = 3;

/** What plan_shot is told about a shot. */
const PLAN = {
  action_in: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe('The place the characters are in, like "on the street, above the grate"'),
  camera_in: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe('Where the camera is and where it points, like "in the sewer, looking up"'),
  camera_sees: z
    .string()
    .trim()
    .min(1)
    .max(600)
    .describe(
      'Only the surroundings in front of the lens, without the characters. A camera in a sewer looking up sees "the grate from below, with the night sky and a street lamp above", not the tunnel walls or water around it',
    ),
  place_name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('A short name for a place showing that view, like "Street Grate From Below"'),
};

/** What a check can find that a new prompt settles. */
const REWRITE = new Set([...REWRITE_CODES, 'JOIN_PROMPT', 'CARD_PROMPT', 'BLOCKOUT_PROMPT']);

/**
 * Gives a planned shot the pictures it needs: the place that fits, the named characters and props,
 * and everyone its card has in the frame. Says what was done, for the Director.
 */
function addPictures(env: ToolEnv, s: Shot, pictures: string[], voices: string[]): string {
  const { db, projectId } = env;
  const places = projectPlaces(db, projectId);
  const isPlace = (id: string) => places.some((p) => p.asset_id === id);
  const named = resolveRefs(db, projectId, pictures, voices).filter((r) => !isPlace(r.asset_id));
  const cast = resolveRefs(db, projectId, castWithoutPicture(db, s), []);
  const { after, before } = joinedSides(db, s);
  const joined = !!after || !!before;
  const fits = s.staging?.places?.filter((p) => p.fits) ?? [];
  // Frames shared with another shot show the place already.
  const place =
    !joined &&
    fits.length &&
    !s.refs.some((r) => r.kind === 'scene' && fits.some((p) => p.asset_id === r.asset_id))
      ? [{ asset_id: fits[0]!.asset_id, role: 'picture' as const }]
      : [];
  const wrong = new Set(wrongPlaces(s).map((p) => p.asset_id));
  const kept = s.refs.filter((r) => !wrong.has(r.asset_id));
  const more = [...named, ...cast, ...place].filter(
    (r, n, all) =>
      !s.refs.some((x) => x.asset_id === r.asset_id) &&
      all.findIndex((x) => x.asset_id === r.asset_id) === n,
  );
  const view = joined
    ? ' It needs no place picture, because the frames it shares show the place.'
    : ` ${placeAdvice(s)}`;
  if (!more.length && !wrong.size) return `${s.code}: planned, and it has its pictures.${view}`;
  const refs = [...kept, ...more].map((r) => ({
    asset_id: r.asset_id,
    role: r.role,
    ...('picture' in r && r.picture && { picture: r.picture }),
  }));
  const pics = refs.filter((r) => r.role === 'picture');
  const heard = refs.filter((r) => r.role === 'voice');
  if (pics.length > 9 || heard.length > 3)
    throw new ToolError(
      `It would have ${pics.length} pictures and ${heard.length} voices. H3 takes 9 and 3. Suggest fewer with set_refs.`,
    );
  if (heard.length && !pics.length) throw new ToolError('A voice needs at least one picture ref.');
  const next = withRefs(env, s, refs);
  const { pictures: p, voices: v } = refNames(next);
  const list = [...p, ...v].join(', ');
  const speak = voiceAdvice(env, next, `${s.description}\n${s.card?.action ?? ''}`);
  // Only filling in what a shot lacks before its first prompt changes nothing of the filmmaker's.
  if (!wrong.size && !joinPromptSections(s.prompt_sections)) {
    setMaterials(db, s.id, { expected_revision: s.revision, refs });
    env.onShotsChanged();
    return `${s.code}: planned. Its pictures and voices are now ${list}.${view}${speak}`;
  }
  propose(env, {
    shotId: s.id,
    kind: 'set_refs',
    reason: wrong.size
      ? 'Takes off a place its camera does not see'
      : 'Adds what the shot card has in the frame',
    before: refNames(s),
    after: { pictures: p, voices: v, refs },
    baseRevision: s.revision,
  });
  return `${s.code}: planned. Suggested these refs, which wait for the filmmaker: ${list}.${view}${speak}`;
}

// ---------- Tools ----------

const SPEAKERS =
  'The voice of each character who is heard in the shot, if they have one: a line, a thought, or a sound like a scream, grunt, gasp or laugh. None when nobody is heard';

const STYLE_ABOUT =
  'take: one unbroken camera take. cuts: one clip with a few timed cuts inside. action: one clip with quick cuts, rendered with the action workflow. Left out, the project decides';

export const TOOLS = [
  tool({
    name: 'get_storyboard',
    description:
      'Lists every shot in order with its code, title, length, style, status, refs and whether it has a prompt. Use before planning changes.',
    input: z.object({}),
    run: async (env) => {
      const all = shotDtos(env.db, env.projectId);
      const lines = all.map((s) => {
        const r = refNames(s);
        return `${s.code} | ${s.title} | ${s.duration_s}s | ${s.style} | ${s.status} | part ${s.part || '-'} | pictures: ${r.pictures.join(', ') || '-'} | voices: ${r.voices.join(', ') || '-'} | prompt: ${s.prompt_sections ? 'yes' : 'no'}${s.join ? ' | one take with the shot before' : ''}`;
      });
      return { result: lines.join('\n') || 'No shots yet.', label: 'Read the storyboard' };
    },
  }),
  tool({
    name: 'get_shot',
    description: 'Reads one shot in full: description, refs and its H3 prompt.',
    input: z.object({ shot: ShotCode }),
    run: async (env, i) => {
      const s = findShot(env.db, env.projectId, i.shot);
      return { result: describeShot(s), label: `Read ${s.code}` };
    },
  }),
  tool({
    name: 'read_story',
    description:
      "Reads the film's full story. Use only when the shot's description leaves out something you need.",
    input: z.object({}),
    run: async (env) => ({
      result: getProject(env.db, env.projectId).project.story || 'No story yet.',
      label: 'Read the story',
    }),
  }),
  tool({
    name: 'add_shots',
    description:
      'Adds new shots to the storyboard, applied straight away. Each shot is one clip of 4 to 15 whole seconds. Pictures and voices are asset names from the project, in the order they should load. Leave places out: each shot gets its place with plan_shot and set_refs.',
    input: z.object({
      after: ShotCode.optional().describe('Insert after this shot; leave out to add at the end'),
      before: ShotCode.optional().describe(
        'Insert before this shot. With after too, the new shot goes between the two',
      ),
      one_take: z
        .boolean()
        .default(false)
        .describe(
          'True when the new shots and the shot named in after or before play as one unbroken camera take, with no cut. Describe only what happens next (or just before), from the same camera',
        ),
      shots: z
        .array(
          z.object({
            part: z.string().max(200).default('').describe('The part or scene this belongs to'),
            title: z.string().min(1).max(300),
            description: z.string().max(20000),
            duration_s: z.number().int().min(4).max(15),
            style: ShotStyle.optional().describe(STYLE_ABOUT),
            pictures: Names.default([]),
            voices: Names.default([]).describe(SPEAKERS),
          }),
        )
        .min(1)
        .max(40),
    }),
    run: async (env, i) => {
      const after = i.after ? changeable(env, i.after).id : undefined;
      const before = i.before
        ? (after ? findShot(env.db, env.projectId, i.before) : changeable(env, i.before)).id
        : undefined;
      if (env.onlyShotId && !after && !before)
        throw new ToolError(
          'Say which side of this shot it goes: name this shot in after or before.',
        );
      // Which place fits depends on where the camera is, so places wait for plan_shot.
      const places = new Set(projectPlaces(env.db, env.projectId).map((p) => p.asset_id));
      let left = false;
      const refs = i.shots.map((s) =>
        resolveRefs(env.db, env.projectId, s.pictures, s.voices).filter((r) => {
          left ||= places.has(r.asset_id);
          return !places.has(r.asset_id);
        }),
      );
      const { shots } = createShots(env.db, env.projectId, {
        request_id: `${env.turnId}:${env.toolUseId}`,
        after_shot_id: after,
        before_shot_id: before,
        one_take: i.one_take,
        shots: i.shots.map((s) => ({
          part: s.part,
          title: s.title,
          description: s.description,
          duration_s: s.duration_s,
          style: s.style,
        })),
      });
      shots.forEach((s, n) => {
        // One take already has the refs of the shot it joins; add any others.
        const have = s.refs.map((r) => ({ asset_id: r.asset_id, role: r.role }));
        const more = refs[n]!.filter((r) => !have.some((h) => h.asset_id === r.asset_id));
        if (more.length)
          setMaterials(env.db, s.id, { expected_revision: s.revision, refs: [...have, ...more] });
      });
      for (const x of shots) env.added?.add(x.id);
      env.onShotsChanged();
      const added = shotDtos(env.db, env.projectId).filter((s) => shots.some((x) => x.id === s.id));
      const codes = added.map((s) => s.code);
      return {
        result: `Added ${codes.join(', ')}.${left ? ' Places were left off: call plan_shot for each shot, then set_refs.' : ''}${i.one_take ? ` They play as one take with ${i.after ?? i.before}, whose characters, props and voices they have. They need no place picture. Each is rendered once the shot it joins has a take in the cut.` : ''}${added.map((s) => voiceAdvice(env, s)).join('')}`,
        label: `Added ${shots.length} ${shots.length === 1 ? 'shot' : 'shots'}`,
      };
    },
  }),
  tool({
    name: 'join_shot',
    description:
      'Sets how one shot starts and ends, applied straight away. It only changes how that shot is rendered, never the shots beside it. start_on_previous true: it is rendered from the last frames of the shot before, as one unbroken take. end_on_next true: it is rendered so it ends on the first frames of the shot after. false: a cut to a new view, the usual. Leave out an end that should stay as it is. Join only shots seen by the same camera, and at most three in a row.',
    input: z.object({
      shot: ShotCode,
      start_on_previous: z.boolean().optional(),
      end_on_next: z.boolean().optional(),
    }),
    run: async (env, i) => {
      const s = setJoin(env.db, changeable(env, i.shot).id, {
        start: i.start_on_previous,
        end: i.end_on_next,
      });
      env.onShotsChanged();
      const { after, before } = joinedSides(env.db, s);
      const how = [
        after ? `starts on the end of ${after.code}` : 'starts with a cut',
        before ? `ends on the start of ${before.code}` : 'ends with a cut',
      ].join(' and ');
      const notes = [after && s.join?.note, before?.join?.note].filter(Boolean).join(' ');
      return {
        result: `${s.code} ${how}.${notes ? ` ${notes} Its place picture can come off, and its prompt has to be written again now if it had one.` : ''}`,
        label: `${s.code} ${how}`,
      };
    },
  }),
  tool({
    name: 'revise_shot',
    description:
      'Suggests new title, description, length, style or part for an existing shot. The filmmaker sees your version next to theirs and chooses; nothing changes until they accept. Give a one-line reason.',
    input: z.object({
      shot: ShotCode,
      title: z.string().min(1).max(300).optional(),
      description: z.string().max(20000).optional(),
      duration_s: z.number().int().min(4).max(15).optional(),
      style: ShotStyle.optional().describe(STYLE_ABOUT),
      part: z.string().max(200).optional(),
      reason: z.string().max(500),
    }),
    run: async (env, i) => {
      const s = changeable(env, i.shot);
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const k of ['title', 'description', 'duration_s', 'style', 'part'] as const) {
        if (i[k] !== undefined && i[k] !== s[k]) {
          before[k] = s[k];
          after[k] = i[k];
        }
      }
      if (!Object.keys(after).length) throw new ToolError('That is what the shot already says.');
      const p = propose(env, {
        shotId: s.id,
        kind: 'revise_shot',
        reason: i.reason,
        before,
        after,
        baseRevision: s.revision,
      });
      return {
        result: `Proposed ${p.id} for ${s.code}. The filmmaker will accept or keep theirs.`,
        label: `Suggested a change to ${s.code}`,
      };
    },
  }),
  tool({
    name: 'plan_shot',
    description:
      'Call this for a shot before set_refs or write_prompt, and again if its description changes. The action and the camera can be in different places: someone can walk on a street while the camera looks up from the sewer below. Saves the plan and tells you which place picture shows what the camera sees, or that a new one has to be built.',
    input: z.object({
      shot: ShotCode,
      ...PLAN,
    }),
    run: async (env, i) => {
      const s = changeable(env, i.shot);
      const { action_in, camera_in, camera_sees } = i;
      let planned: Shot;
      try {
        planned = await planShot(env, s, { action_in, camera_in, camera_sees });
      } catch (e) {
        if (!(e instanceof PlacesBusy)) throw e;
        throw new ToolError(
          `The model was too busy to compare the place pictures with ${s.code}, so it is not planned. Don't pick refs or write its prompt now. Tell the filmmaker to ask again in a few minutes.`,
        );
      }
      env.onShotsChanged();
      const wrong = wrongPlaces(planned).map((p) => p.name);
      // The build button comes from here, so it never depends on a second tool call.
      const st = planned.staging!;
      const taken = assetNamed(projectAssetList(env.db, env.projectId), i.place_name);
      // Joined shots already show the place in the frames they share.
      const { after, before } = joinedSides(env.db, planned);
      const needs: AssetNeed[] =
        !after && !before && st.places && !st.places.some((p) => p.fits)
          ? [
              {
                name: taken ? `${i.place_name} (${s.code} view)` : i.place_name,
                kind: 'scene',
                description: `${st.camera_sees} Seen from this camera: ${st.camera_in}. The place is empty: no people, no parts of people.`,
                shots: [s.code],
              },
            ]
          : [];
      return {
        result:
          `Planned ${s.code}. ${after || before ? `It is one take with ${[after, before].flatMap((x) => (x ? [x.code] : [])).join(' and ')}, whose frames already show the place. Leave place pictures off.` : placeAdvice(planned)}` +
          (needs.length
            ? ` The filmmaker now sees a button to build ${needs[0]!.name}, so don't call request_assets for it. Don't suggest refs with it or write the prompt until it is built.`
            : '') +
          (wrong.length ? ` The shot has ${wrong.join(', ')} now: suggest refs without it.` : ''),
        label: `Planned where ${s.code} happens`,
        ...(needs.length && { needs }),
      };
    },
  }),
  tool({
    name: 'set_refs',
    description:
      'Suggests the Picture refs (up to 9, in load order) and voices (up to 3) for an existing shot, by asset name. An asset with other pictures, such as the same person in other clothes, is named with the one this shot needs: "Kai (Dry clothes)"; "Kai (Look)" goes back to the usual one, and "Kai" keeps what the shot has. The filmmaker accepts or keeps theirs. Needs plan_shot first. Use a place only if its picture shows what the camera sees.',
    input: z.object({
      shot: ShotCode,
      pictures: Names,
      voices: Names.default([]).describe(SPEAKERS),
      keep_place: z
        .boolean()
        .default(false)
        .describe('Only when the filmmaker asked for a place picture that does not fit'),
      reason: z.string().max(500),
    }),
    run: async (env, i) => {
      const s = changeable(env, i.shot);
      const refs = resolveRefs(env.db, env.projectId, i.pictures, i.voices);
      if (!s.staging) throw needsPlan(s);
      for (const r of refs) {
        const look = lookFor(env.db, env.projectId, s.part, r.asset_id);
        if (look === null || r.picture === undefined || r.picture === look) continue;
        const a = projectAssetList(env.db, env.projectId).find((x) => x.asset_id === r.asset_id)!;
        throw new ToolError(
          `The filmmaker chose ${refLabel({ name: a.name, picture: look || LOOK_NAME })} for every shot of this scene. Use that one. Only they can change it, under Clothes on Direct.`,
        );
      }
      const next = withRefs(env, s, refs);
      const places = projectPlaces(env.db, env.projectId).filter((x) =>
        refs.some((r) => r.asset_id === x.asset_id),
      );
      // Only a place's usual picture is compared with the shot.
      const compared = places.filter(
        (x) => !next.refs.find((r) => r.asset_id === x.asset_id)?.picture,
      );
      for (const x of s.staging.places && !i.keep_place ? compared : []) {
        const seen = s.staging.places?.find(
          (y) => y.asset_id === x.asset_id && y.version === x.version,
        );
        if (!seen)
          throw new ToolError(
            `${x.name} is new since ${s.code} was planned. Call plan_shot again.`,
          );
        if (!seen.fits) throw new ToolError(placeAdvice(s));
      }
      const p = propose(env, {
        shotId: s.id,
        kind: 'set_refs',
        reason: i.reason,
        before: refNames(s),
        after: { pictures: refNames(next).pictures, voices: i.voices, refs },
        baseRevision: s.revision,
      });
      const unseen = nameList(castWithoutPicture(env.db, next));
      return {
        result: `Proposed ${p.id} for ${s.code}.${places.length ? '' : ` It has no place picture. ${placeAdvice(s)}`}${unseen ? ` The shot card has ${unseen} in the frame, but these refs leave ${unseen} out. Suggest them again with ${unseen}, or tell the filmmaker that the card and the refs disagree.` : ''}${voiceAdvice(env, next)}`,
        label: `Suggested refs for ${s.code}`,
      };
    },
  }),
  tool({
    name: 'write_prompt',
    description:
      'Writes the structured H3 prompt for a shot from its description, plan and refs. Needs plan_shot first. A first prompt is a suggestion: the shot cannot render or be staged until the filmmaker accepts it. A new prompt for a shot that already has one is saved right away and is what renders next; the filmmaker can go back to the old one.',
    input: z.object({
      shot: ShotCode,
      notes: z
        .string()
        .max(600, 'at most 600 characters: leave out what the shot, its plan and its refs say')
        .default('')
        .describe(
          "Only what the filmmaker asked for that the shot's description, plan and refs don't already say. The writer reads those itself, so never restate the shot. Usually empty",
        ),
      keep_place: z
        .boolean()
        .default(false)
        .describe('Only when the filmmaker asked to keep a place picture that does not fit'),
      leave_out: z
        .boolean()
        .default(false)
        .describe(
          'Only when the filmmaker wants someone on the shot card kept out of the frame instead of adding their picture',
        ),
    }),
    run: async (env, i) => {
      let s = changeable(env, i.shot);
      if (!s.staging) throw needsPlan(s);
      if (!i.keep_place) refuseWrongPlace(s, 'write the prompt');
      const unseen = nameList(castWithoutPicture(env.db, s));
      if (unseen && !i.leave_out)
        throw new ToolError(
          `The shot card of ${s.code} has ${unseen} in the frame, but no picture of ${unseen} is on the shot, so H3 would make up a stranger. Suggest refs that include ${unseen} with set_refs, and write the prompt after the filmmaker accepts.`,
        );
      // Whoever is heard brings their own voice, or H3 makes one up.
      const voiced = addVoices(env.db, s);
      s = voiced.shot;
      if (voiced.added.length) env.onShotsChanged();
      const written = await writePromptSections(env, s, i.notes);
      const sections = written.sections;
      const chars = joinPromptSections(sections).length;
      const noRefs = !s.refs.some((r) => r.role === 'picture')
        ? ' The shot has no Picture refs: if it shows a character, place or prop that is not in the project, call request_assets.'
        : '';
      const warn =
        (chars > 7000 ? ` It is ${chars} characters, over H3's 7,000.` : '') +
        noRefs +
        (voiced.added.length
          ? ` Added the voice of ${nameList(voiced.added)} to the shot, because they are heard in it.`
          : '') +
        guideNote(written);
      const has = !!joinPromptSections(s.prompt_sections);
      // Writing takes a while; don't suggest words for refs or a description that moved on.
      if (getShot(env.db, s.id).revision !== s.revision)
        throw new ToolError(
          `${s.code} changed while its prompt was being written. Read it again with get_shot, then write the prompt again.`,
        );
      const next = {
        shotId: s.id,
        kind: 'set_prompt' as const,
        reason: i.notes || (has ? 'A new prompt' : 'The first prompt'),
        before: { prompt_sections: s.prompt_sections },
        after: { prompt_sections: sections },
        baseRevision: s.revision,
      };
      if (has) {
        const p = savePrompt(env.db, { ...next, projectId: env.projectId, turnId: env.turnId });
        env.onProposal(p);
        env.onShotsChanged();
        return {
          result: `Saved ${p.id}: a new prompt for ${s.code} (${chars} characters). It is what the next render uses; the filmmaker can go back to the old one.${warn}`,
          label: `Saved a new prompt for ${s.code}${guideLabel(written)}`,
        };
      }
      const p = propose(env, next);
      return {
        result: `Proposed ${p.id}: a first prompt for ${s.code} (${chars} characters). It is used once the filmmaker accepts it, and ${s.code} can't be staged before that.${warn}`,
        label: `Suggested a first prompt for ${s.code}${guideLabel(written)}`,
      };
    },
  }),
  tool({
    name: 'request_assets',
    description:
      "Asks the filmmaker to build characters, places or props that shots need but the project doesn't have. Each one shows as a button that opens the asset builder with your description filled in. Call it instead of writing a prompt or picking refs that would leave an identity unlocked.",
    input: z.object({
      needs: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(200),
            kind: z.enum(['character', 'scene', 'prop']).describe('scene means a place'),
            description: z
              .string()
              .max(2000)
              .describe(
                "What it looks like, for the asset builder: age, build, clothes, materials, light. For a close-up of someone in the project, like their hands: the same clothes as in that person's picture, in the library's words. For a place: what the camera sees, and from where",
              ),
            shots: z.array(ShotCode).max(500).default([]),
          }),
        )
        .min(1)
        .max(12),
    }),
    run: async (env, i) => {
      const have = projectAssetList(env.db, env.projectId);
      const missing = i.needs.filter((n) => !assetNamed(have, n.name));
      const already = i.needs.length - missing.length;
      if (!missing.length)
        throw new ToolError('All of those are already in the project. Use them as refs.');
      const asked = new Set(env.asked?.map((n) => n.name.trim().toLowerCase()));
      const needs = missing.filter((n) => !asked.has(n.name.trim().toLowerCase()));
      if (!needs.length)
        return {
          result: `The filmmaker already has a button to build ${missing.map((x) => x.name).join(', ')}. Wait for them.`,
          label: 'Already asked for the build',
        };
      const n = needs.length;
      return {
        result:
          `Asked the filmmaker to build ${needs.map((x) => x.name).join(', ')}. ` +
          'Wait for them before writing prompts that depend on these.' +
          (already ? ` ${already} named were already in the project.` : ''),
        label: `${n} ${n === 1 ? 'asset needs' : 'assets need'} building first`,
        needs,
      };
    },
  }),
  tool({
    name: 'stage_render',
    description:
      "Stages shots into the project's next batch, after the same checks a render runs. Nothing renders until the filmmaker sends the batch from Render, so staging costs nothing. Shots that fail a check come back with the reason.",
    input: z.object({ shots: z.array(ShotCode).min(1).max(500) }),
    run: async (env, i) => {
      const ids = i.shots.map((c) => changeable(env, c).id);
      const r = stageShots(env.db, env.projectId, { shot_ids: ids });
      env.onShotsChanged();
      const codes = new Map(r.batch.jobs.map((j) => [j.shot_id, j.shot_code]));
      const staged = ids
        .filter((id) => !r.skipped.some((s) => s.shot_id === id))
        .map((id) => codes.get(id));
      const skipped = r.skipped.map(
        (s) => `${s.code}: ${s.problems.map((p) => p.message).join(' ')}`,
      );
      return {
        result: [
          staged.length
            ? `Staged ${staged.join(', ')} in Batch ${r.batch.number} (${r.batch.counts.staged} staged in all). The filmmaker sends it from Render.`
            : 'Nothing was staged.',
          ...(skipped.length ? [`Left out: ${skipped.join(' | ')}`] : []),
        ].join('\n'),
        label: staged.length
          ? `Staged ${staged.length} shot${staged.length === 1 ? '' : 's'} in Batch ${r.batch.number}`
          : 'Could not stage the shots',
      };
    },
  }),
  tool({
    name: 'draft_cards',
    description:
      "Second step of directing a scene, after its shots exist and before their pictures and prompts. Writes the scene card and a shot card for every shot of the scene that has none: who is where, the light, and each shot's one job, framing, steps, start, end and acting. Cards that are there are never changed. Returns the cards, the lines and events of the story no shot shows, and the lengths the action needs. In a shot's own chat it writes only that shot's card.",
    input: z.object({
      part: z
        .string()
        .max(200)
        .default('')
        .describe("The scene: the part its shots share. Leave out in a shot's own chat"),
    }),
    run: async (env, i) => {
      const alone = env.onlyShotId ? getShot(env.db, env.onlyShotId) : undefined;
      const all = shotDtos(env.db, env.projectId);
      const name = i.part.trim().toLowerCase();
      const part = alone ? alone.part : all.find((s) => s.part.toLowerCase() === name)?.part;
      if (part === undefined)
        throw new ToolError(
          `No scene called ${i.part || '(nothing)'}. Scenes: ${[...new Set(all.map((s) => s.part))].filter(Boolean).join(', ') || 'none yet'}.`,
        );
      const { db, call } = env;
      const out = await draftCards(
        { db, llm: call.llm, turn: { turnId: env.turnId, signal: call.signal } },
        env.projectId,
        part,
        false,
        undefined,
        alone?.id,
      );
      if (out.clothes.length)
        return {
          result: `No card was written. ${askText(out.clothes)} Tell the filmmaker this in a line or two and stop here: draft the cards after they chose. Never choose for them.`,
          label: `Asked what ${nameList(out.clothes.map((x) => x.name))} ${out.clothes.length === 1 ? 'wears' : 'wear'} in this scene`,
        };
      const lines: string[] = [];
      for (const { shot, seconds } of out.lengths) {
        const s = findShot(db, env.projectId, shot);
        const from = `${s.duration_s} to ${seconds} seconds`;
        if (env.added?.has(s.id)) {
          patchShot(db, s.id, { expected_revision: s.revision, duration_s: seconds });
          lines.push(`${shot} now runs ${seconds} seconds instead of ${s.duration_s}.`);
        } else if (!joinPromptSections(s.prompt_sections)) {
          propose(env, {
            shotId: s.id,
            kind: 'revise_shot',
            reason: 'Its steps and lines need this long',
            before: { duration_s: s.duration_s },
            after: { duration_s: seconds },
            baseRevision: s.revision,
          });
          lines.push(`Suggested ${from} for ${shot}. The filmmaker decides.`);
        } else lines.push(`${shot} would play better at ${seconds} seconds than ${s.duration_s}.`);
      }
      env.onShotsChanged();
      const now = shotDtos(db, env.projectId).filter((s) =>
        alone ? s.id === alone.id : s.part === part,
      );
      const scene = sceneCard(db, env.projectId, part);
      const n = out.shots.length;
      return {
        result: [
          n || out.scene
            ? `Wrote ${[out.scene && 'the scene card', n && `the cards of ${out.shots.join(', ')}`].filter(Boolean).join(' and ')}.`
            : 'Every card was there already.',
          ...lines,
          ...(scene ? [`Scene card:\n${cardText(SCENE_CARD_FIELDS, scene)}`] : []),
          ...now.flatMap((s) =>
            s.card
              ? [`${s.code} ${s.title}, ${s.duration_s}s:\n${cardText(SHOT_CARD_FIELDS, s.card)}`]
              : [],
          ),
          out.left_out.length
            ? `In the story, but in no shot:\n${out.left_out.map((x) => `- ${x}`).join('\n')}`
            : 'Nothing of the story was reported missing.',
        ].join('\n\n'),
        label: n
          ? `Drafted ${n} shot ${n === 1 ? 'card' : 'cards'}`
          : out.scene
            ? 'Drafted the scene card'
            : 'The cards were there already',
      };
    },
  }),
  tool({
    name: 'prepare_shots',
    description:
      "Third step of directing a scene: plans the camera and picks the pictures of several shots at once, from their cards. For each shot it does what plan_shot does, adds the place picture that shows what the camera sees, and adds everyone the shot card has in the frame. On a shot without a prompt, pictures that are only added go straight in. Taking a picture off, or changing a shot that has a prompt, is a suggestion the filmmaker accepts. Shots whose place doesn't exist yet come back with a build button.",
    input: z.object({
      shots: z
        .array(
          z.object({
            shot: ShotCode,
            ...PLAN,
            pictures: Names.default([]).describe(
              'Characters and props the shot shows, by asset name. Leave places out: they are picked for you',
            ),
            voices: Names.default([]).describe(SPEAKERS),
          }),
        )
        .min(1)
        .max(20),
    }),
    run: async (env, i) => {
      const needs: AssetNeed[] = [];
      const lines: string[] = [];
      let ready = 0;
      for (const { shot, pictures, voices, ...plan } of i.shots) {
        env.call.signal?.throwIfAborted();
        const r = await runTool(env, 'plan_shot', { shot, ...plan });
        if (!r.ok) {
          lines.push(`${shot}: ${r.result}`);
          continue;
        }
        for (const n of r.needs ?? []) {
          // Two shots with the same view wait for one place, not two.
          const twin = needs.find((x) => x.name.toLowerCase() === n.name.toLowerCase());
          if (twin) twin.shots.push(...n.shots);
          else needs.push(n);
        }
        try {
          lines.push(addPictures(env, findShot(env.db, env.projectId, shot), pictures, voices));
          ready += 1;
        } catch (e) {
          if (!(e instanceof ToolError)) throw e;
          lines.push(`${shot}: ${e.message}`);
        }
      }
      return {
        result: `${lines.join('\n')}${needs.length ? `\n\nThe filmmaker now sees a button to build ${nameList(needs.map((n) => n.name))}. Don't call request_assets for it, and leave the prompts of ${nameList([...new Set(needs.flatMap((n) => n.shots))])} until it is built.` : ''}`,
        label: `Planned ${ready} ${ready === 1 ? 'shot' : 'shots'} and their pictures`,
        ...(needs.length && { needs }),
      };
    },
  }),
  tool({
    name: 'write_prompts',
    description:
      "Fourth step of directing a scene: writes the H3 prompts of several shots at once, from their cards, plans and pictures. The same as write_prompt for each, so first prompts wait for the filmmaker's yes. Shots that have a prompt, or one waiting for a yes, are passed over unless again is true. Shots waiting for a place or for another decision are left out and named.",
    input: z.object({
      shots: z.array(ShotCode).min(1).max(20),
      again: z
        .boolean()
        .default(false)
        .describe(
          'Write new prompts for shots that have one: when check_shots says to, or the filmmaker asked',
        ),
    }),
    run: async (env, i) => {
      const lines = new Map<string, string>();
      const todo: string[] = [];
      for (const s of new Map(
        i.shots.map((c) => [c, changeable(env, c)] as const).map(([, s]) => [s.id, s]),
      ).values()) {
        const open = openSuggestions(env.db, s);
        const st = s.staging;
        const beside = joinedSides(env.db, s);
        const why = open.some((p) => p.kind !== 'set_prompt')
          ? 'left out: a change you suggested to it is not decided yet.'
          : !i.again && joinPromptSections(s.prompt_sections)
            ? 'has a prompt already.'
            : !i.again && open.length
              ? 'has a first prompt waiting for the filmmaker.'
              : st?.places &&
                  !st.places.some((p) => p.fits) &&
                  !beside.after &&
                  !beside.before &&
                  !s.refs.some((r) => r.kind === 'scene')
                ? 'left out: the place its camera sees has to be built first.'
                : '';
        lines.set(s.code, why);
        if (!why) todo.push(s.code);
      }
      let done = 0;
      const next = [...todo];
      const work = async () => {
        for (let code = next.shift(); code; code = next.shift()) {
          env.call.signal?.throwIfAborted();
          try {
            const r = await runTool(env, 'write_prompt', { shot: code });
            if (r.ok) done += 1;
            lines.set(code, r.result);
          } catch (e) {
            // One shot the model failed on doesn't lose the prompts of the others.
            if (env.call.signal?.aborted) throw e;
            lines.set(code, `failed: ${describeLlmError(e)}`);
          }
        }
      };
      await Promise.all(Array.from({ length: WRITERS }, work));
      return {
        result: [...lines].map(([code, said]) => `${code}: ${said}`).join('\n'),
        label:
          done > 0
            ? `Wrote ${done} ${done === 1 ? 'prompt' : 'prompts'}`
            : todo.length
              ? 'Could not write the prompts'
              : 'No prompt can be written yet',
      };
    },
  }),
  tool({
    name: 'check_shots',
    description:
      'Last step of directing a scene: runs the checks a render runs and says where each shot stands. The filmmaker sees the list with the buttons to accept the prompts and stage what is ready, so end there and never stage by yourself.',
    input: z.object({ shots: z.array(ShotCode).min(1).max(100) }),
    run: async (env, i) => {
      const ids = i.shots.map((c) => findShot(env.db, env.projectId, c).id);
      const list = shotsReady(env.db, env.projectId, ids);
      const says = {
        fix: 'stopped by a check',
        accept: 'waiting for the filmmaker to accept your suggestion',
        ready: 'ready to render',
        staged: 'staged or rendering already',
        rendered: 'has a take already',
      };
      const ready = list.filter((s) => s.state === 'ready' || s.state === 'accept').length;
      return {
        result: list
          .map((s) => {
            const found = [...s.problems, ...s.warnings];
            const again =
              s.state !== 'staged' &&
              s.state !== 'rendered' &&
              found.some((p) => REWRITE.has(p.code))
                ? ' write_prompts with again can fix this: try it once.'
                : '';
            return `${s.code}: ${says[s.state]}.${found.map((p) => ` ${p.message}`).join('')}${again}`;
          })
          .join('\n'),
        label: `Checked ${list.length} ${list.length === 1 ? 'shot' : 'shots'}, ${ready} passed`,
        checked: list.map((s) => s.shot_id),
      };
    },
  }),
];

const TOOL_PARAMS: Anthropic.Beta.Messages.BetaTool[] = TOOLS.map((t) => {
  const schema = z.toJSONSchema(t.input, { io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: t.name,
    description: t.description,
    input_schema: schema as Anthropic.Beta.Messages.BetaTool['input_schema'],
    eager_input_streaming: true,
  };
});

/** Whole film has the story and the storyboard in its instructions already. */
const NOT_IN = {
  film: ['read_story'],
  shot: ['get_storyboard', 'prepare_shots', 'write_prompts', 'check_shots'],
};
const allowed = (name: string, oneShot: boolean) =>
  !NOT_IN[oneShot ? 'shot' : 'film'].includes(name);

/** The tools the Director gets in a chat. */
export const toolParams = (oneShot: boolean) => TOOL_PARAMS.filter((t) => allowed(t.name, oneShot));

/** Runs one tool call. Bad input and refused changes come back as error results. */
export async function runTool(
  env: ToolEnv,
  name: string,
  input: unknown,
): Promise<ToolOut & { ok: boolean }> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t || !allowed(name, !!env.onlyShotId))
    return { result: `There is no tool ${name}.`, label: name, ok: false };
  const parsed = t.input.safeParse(input);
  if (!parsed.success) {
    return {
      result: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      label: `Tried ${name}`,
      ok: false,
    };
  }
  try {
    return { ...(await t.run(env, parsed.data)), ok: true };
  } catch (e) {
    if (e instanceof ToolError) return { result: e.message, label: `Tried ${name}`, ok: false };
    if (e instanceof HttpError) {
      const d = e.detail as { message?: string } | string;
      return {
        result: typeof d === 'string' ? d : (d.message ?? e.message),
        label: `Tried ${name}`,
        ok: false,
      };
    }
    throw e;
  }
}

export { getShot };
