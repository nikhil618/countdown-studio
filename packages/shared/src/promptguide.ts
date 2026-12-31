/**
 * The studio's asset and prompt guide as code: how a shot prompt is laid out, and the checks
 * every prompt must pass before a render is staged or queued.
 *
 * Layout: MiniMax's full-reference (R2V) rewrite format, six labelled fields in order
 * (https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md).
 * The studio writes subject_definitions from the shot's refs and each asset's exact words; the
 * cloud LLM writes the rest. Two older layouts still join, edit and check: plain paragraphs
 * (refmap, identity, action, camera, look, sound, negative) and the first six bracketed
 * sections (output, look, characters, props, timeline, negative).
 */

import { bodyOf, clothesOff } from './clothes.js';
import { nameList } from './cast.js';
import { VIEW_SECONDS, clipViews, type ShotStyle } from './clips.js';
import { heardIn } from './voices.js';

/** The sections of a shot prompt, in the order they are sent. The header is H3's field name. */
export const H3_SECTIONS = [
  { key: 'subjects', header: 'subject_definitions', by: 'studio' },
  { key: 'summary', header: 'summary', by: 'llm' },
  { key: 'retention', header: 'retention_analysis', by: 'llm' },
  { key: 'description', header: 'detailed_description', by: 'llm' },
  { key: 'soundscape', header: 'overall_soundscape', by: 'llm' },
  { key: 'music', header: 'non_diegetic_music', by: 'llm' },
] as const;
export type H3SectionKey = (typeof H3_SECTIONS)[number]['key'];

/** The sections the LLM fills. */
export const LLM_SECTIONS = H3_SECTIONS.filter((s) => s.by === 'llm').map((s) => s.key);

/** Sections the studio rewrites from the library whenever a shot is read, in any layout. */
const STUDIO_KEYS = ['subjects', 'refmap', 'identity'];

/** Whether two prompts say the same, apart from the parts the studio keeps up to date itself. */
export function samePrompt(
  a: Record<string, string> | null | undefined,
  b: Record<string, string> | null | undefined,
): boolean {
  const words = (p: typeof a) =>
    Object.entries(p ?? {})
      .filter(([k, v]) => !STUDIO_KEYS.includes(k) && v.trim())
      .sort(([x], [y]) => (x < y ? -1 : 1));
  return JSON.stringify(words(a)) === JSON.stringify(words(b));
}

/** The plain-paragraph layout used before the official one. Kept so its prompts still work. */
export const PARAGRAPH_SECTIONS = [
  { key: 'refmap', header: 'REFERENCES', by: 'studio' },
  { key: 'identity', header: 'IDENTITY', by: 'studio' },
  { key: 'action', header: 'ACTION', by: 'llm' },
  { key: 'camera', header: 'CAMERA', by: 'llm' },
  { key: 'look', header: 'LOOK', by: 'llm' },
  { key: 'sound', header: 'SOUND', by: 'llm' },
  { key: 'negative', header: 'MUST STAY THE SAME', by: 'llm' },
] as const;
const PARAGRAPH_LLM = PARAGRAPH_SECTIONS.filter((s) => s.by === 'llm').map((s) => s.key);

/** The six-section layout used before the guide. Kept so older prompts still join and edit. */
export const LEGACY_H3_SECTIONS = [
  { key: 'output', header: 'OUTPUT SPECIFICATION' },
  { key: 'look', header: 'OVERALL LOOK' },
  { key: 'characters', header: 'CHARACTER AND SPATIAL CONTINUITY' },
  { key: 'props', header: 'PROP STATE CONTINUITY' },
  { key: 'timeline', header: 'TIMELINE AND REFERENCE MAPPING' },
  { key: 'negative', header: 'NEGATIVE CONSTRAINTS' },
] as const;

const LEGACY_ONLY = ['output', 'characters', 'props', 'timeline'];
const PARAGRAPH_ONLY = ['refmap', 'identity', 'action', 'camera', 'sound'];
const R2V_KEYS: string[] = H3_SECTIONS.map((s) => s.key);

export type PromptLayout = 'r2v' | 'paragraphs' | 'legacy';

/** Which layout a prompt is written in. An empty prompt counts as the current one. */
export function promptLayout(sections: Record<string, string> | null | undefined): PromptLayout {
  if (!sections) return 'r2v';
  const filled = (k: string) => !!sections[k]?.trim();
  if (R2V_KEYS.some(filled)) return 'r2v';
  if (LEGACY_ONLY.some(filled) && !PARAGRAPH_ONLY.some(filled)) return 'legacy';
  if (Object.keys(sections).some(filled)) return 'paragraphs';
  return 'r2v';
}

/** True when the sections use the first, six-section layout. */
export function isLegacyPrompt(sections: Record<string, string> | null | undefined): boolean {
  return promptLayout(sections) === 'legacy';
}

/** True when a written prompt uses either older layout, so "Write it again" would update it. */
export function isOldLayout(sections: Record<string, string> | null | undefined): boolean {
  return promptLayout(sections) !== 'r2v';
}

/** The section list a prompt uses, for showing and editing it. */
export function sectionsFor(
  sections: Record<string, string> | null | undefined,
): readonly { key: string; header: string; by?: 'studio' | 'llm' }[] {
  const layout = promptLayout(sections);
  return layout === 'legacy'
    ? LEGACY_H3_SECTIONS
    : layout === 'paragraphs'
      ? PARAGRAPH_SECTIONS
      : H3_SECTIONS;
}

/**
 * Joins prompt sections into the text sent to the workflow. Current prompts go as H3's labelled
 * fields ("summary:" on its own line, then the text); plain-paragraph prompts as paragraphs;
 * the first layout keeps its bracketed headers. Unknown keys follow, in order.
 */
export function joinPromptSections(sections: Record<string, string> | null): string {
  if (!sections) return '';
  const layout = promptLayout(sections);
  const list = sectionsFor(sections);
  const known: string[] = list.map((s) => s.key);
  const parts: string[] = [];
  for (const s of list) {
    const t = sections[s.key]?.trim();
    if (!t) continue;
    parts.push(
      layout === 'r2v' ? `${s.header}:\n${t}` : layout === 'legacy' ? `[${s.header}]\n${t}` : t,
    );
  }
  for (const [k, v] of Object.entries(sections)) {
    if (!known.includes(k) && v.trim()) parts.push(v.trim());
  }
  return parts.join('\n\n');
}

// ---------- Subject definitions, written by the studio ----------

export type GuideRef = {
  name: string;
  kind: string;
  /** The asset's exact words; empty when it has none yet. */
  exact_words: string;
  /** Its picture is a full sheet: the same character from every side, and the face. */
  sheet?: boolean;
  /** A character's own voice in the library, by its name in `voices`. */
  voice?: string;
};

export type GuideShot = {
  duration_s: number;
  frame_shape: string;
  /** Picture refs in load order: the first is <Subject 1>. */
  pictures: GuideRef[];
  /**
   * Voice refs in load order: the first is <Audio 1>. `of` is the character it is linked to, so
   * the prompt can say whose voice it is instead of naming a file.
   */
  voices: { name: string; of?: string }[];
  /** Seconds at each end that are another take's, already filmed; the clip is that much longer. */
  held?: { start_s: number; end_s: number };
  /** It has a shot card, so its prompt is short: the card settled what the shot needs. */
  carded?: boolean;
  /** Left out for one take. The others have timed cuts inside the clip. */
  style?: ShotStyle;
};

const KIND_WORD: Record<string, string> = {
  character: 'the character',
  costume: 'the costume',
  scene: 'the place',
  prop: 'the prop',
  layout: 'the layout',
};

/** "the character", "the place": how a prompt introduces a reference. */
export const assetKindWords = (kind: string) => KIND_WORD[kind] ?? 'the reference';

const sentence = (s: string) => {
  const t = s.trim().replace(/\s+/g, ' ');
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

/** The character view with every side and the face in one picture. */
export const FULL_SHEET = 'Full sheet';

/** Said of a full sheet, so H3 doesn't read its panels as several people. */
export const SHEET_NOTE =
  'The reference picture is a sheet of this one character seen from the front, the back and both sides, with a close-up of the face.';

const VOICE_ROLE = ', a voice-timbre reference.';

/** What follows "the voice" in a prompt: "of June Mercer", or the file's own name. */
const voiceLabel = (v: { name: string; of?: string }) => (v.of ? `of ${v.of}` : v.name);

/**
 * subject_definitions for a shot: one line per reference, in load order. A picture's line
 * carries its exact words from the library unchanged.
 */
export function studioSections(shot: GuideShot): { subjects: string } {
  const lines = shot.pictures.map((p, i) => {
    const head = `<Subject ${i + 1}> is ${KIND_WORD[p.kind] ?? 'the reference'} ${p.name}`;
    const says = [p.exact_words.trim() && sentence(p.exact_words), p.sheet && SHEET_NOTE];
    const words = says.filter(Boolean).join(' ');
    return words ? `${head}: ${words}` : `${head}.`;
  });
  shot.voices.forEach((v, i) =>
    lines.push(`<Audio ${i + 1}> is the voice ${voiceLabel(v)}${VOICE_ROLE}`),
  );
  return { subjects: lines.join('\n') };
}

/**
 * The retention_analysis lines the writer starts from: each reference keeps its look, while
 * pose, framing and background come from the shot. This is how the reference pictures, which
 * are plain studio shots facing the camera, are kept from setting the framing.
 */
export function retentionFor(shot: GuideShot): string {
  const lines = shot.pictures.map((p, i) => {
    const tag = `<Subject ${i + 1}> (appears in [Shot 1]): fully_preserved - `;
    if (p.kind === 'scene')
      return `${tag}the materials, colors and light of ${p.name} are kept; the camera position and framing come from this shot.`;
    if (p.kind === 'prop')
      return `${tag}the shape, colors and markings of ${p.name} are kept; how it is held and framed comes from this shot.`;
    if (p.sheet)
      return `${tag}the face, hair, build and clothes of ${p.name} are kept from the sheet, and one ${p.name} is in the shot; the pose, framing and background come from this shot, not the sheet.`;
    return `${tag}the face, hair, build and clothes of ${p.name} are kept; the pose, framing and background come from this shot, not the reference picture.`;
  });
  shot.voices.forEach((v, i) =>
    lines.push(
      `<Audio ${i + 1}>: reference - the voice timbre and delivery of ${v.of ?? v.name} are followed without copying its original words.`,
    ),
  );
  return lines.join('\n');
}

/** The plain-paragraph layout's reference map and identity, for repairing its prompts. */
export function paragraphSections(shot: GuideShot): { refmap: string; identity: string } {
  const secs = Number.isInteger(shot.duration_s) ? shot.duration_s : shot.duration_s.toFixed(1);
  const map = [`Create a ${secs}-second ${shot.frame_shape} video.`];
  shot.pictures.forEach((p, i) =>
    map.push(`<Subject ${i + 1}> is ${KIND_WORD[p.kind] ?? 'the reference'} ${p.name}.`),
  );
  shot.voices.forEach((v, i) => map.push(`<Audio ${i + 1}> is the voice ${voiceLabel(v)}.`));
  if (shot.pictures.length)
    map.push(
      'Use the references only for how each one looks, not for pose, framing or background.',
    );
  return { refmap: map.join(' '), identity: identityFor(shot.pictures) };
}

/** The plain-paragraph identity: each picture's exact words from the library, in slot order. */
export function identityFor(pictures: Pick<GuideRef, 'exact_words'>[]): string {
  return pictures
    .map((p, i) => (p.exact_words.trim() ? `<Subject ${i + 1}> is ${sentence(p.exact_words)}` : ''))
    .filter(Boolean)
    .join(' ');
}

/**
 * A plain-paragraph prompt with its identity paragraph rebuilt from the library as it is now.
 * Prompts in other layouts come back unchanged (repairPrompt rebuilds current ones).
 */
export function withLibraryIdentity(
  sections: Record<string, string> | null,
  pictures: Pick<GuideRef, 'exact_words'>[],
): Record<string, string> | null {
  if (!sections || promptLayout(sections) !== 'paragraphs') return sections;
  const identity = identityFor(pictures);
  return sections.identity === identity ? sections : { ...sections, identity };
}

// ---------- Self-repair ----------

/** What the studio put right in a saved prompt so it fits the shot as it is now. */
export type PromptRepair = 'OPENING_LINE' | 'TAGS_RENUMBERED' | 'EXACT_WORDS';

type MapEntry = { kind: string; name: string };

/** Reads a reference map the studio wrote. Undefined when someone wrote their own. */
function readRefmap(refmap: string) {
  const text = refmap.trim();
  if (!/^Create a [\d.]+-second \S+ video\./.test(text)) return undefined;
  const pictures = new Map<number, MapEntry>();
  const voices = new Map<number, MapEntry>();
  for (const part of text.split(/(?=<(?:Subject|Audio) \d+> is )|(?=Use the references only)/)) {
    const m = /^<(Subject|Audio) (\d+)> is (the [a-z]+) (.+)\.\s*$/s.exec(part);
    if (m) (m[1] === 'Audio' ? voices : pictures).set(Number(m[2]), { kind: m[3]!, name: m[4]! });
  }
  return { pictures, voices };
}

/**
 * Where each old number points now, matched by name. A number whose asset is off the shot goes
 * past the last slot, so the checks catch it instead of it landing on another asset. An asset
 * renamed or swapped in place (same slot, same kind) keeps its number.
 */
function renumber(old: Map<number, MapEntry>, now: MapEntry[]): Map<number, number> {
  const to = new Map<number, number>();
  const taken = new Set<number>();
  for (const [n, e] of old) {
    const i = now.findIndex((x, at) => !taken.has(at) && norm(x.name) === norm(e.name));
    if (i < 0) continue;
    taken.add(i);
    to.set(n, i + 1);
  }
  for (const [n, e] of old) {
    if (to.has(n)) continue;
    const inPlace = !taken.has(n - 1) && now[n - 1]?.kind === e.kind;
    if (inPlace) taken.add(n - 1);
    to.set(n, inPlace ? n : now.length + n);
  }
  return to;
}

/** Reads subject_definitions the studio wrote. Undefined when a line was written by hand. */
function readSubjects(subjects: string) {
  const pictures = new Map<number, MapEntry>();
  const voices = new Map<number, MapEntry>();
  for (const line of subjects
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)) {
    const m =
      /^<(Subject|Audio) (\d+)> is (the [a-z]+) (.+?)(?:: .*|, a voice-timbre reference\.|\.)$/s.exec(
        line,
      );
    if (!m) return undefined;
    (m[1] === 'Audio' ? voices : pictures).set(Number(m[2]), { kind: m[3]!, name: m[4]! });
  }
  return { pictures, voices };
}

/** Moves each tag in the model's sections to its asset's slot now. */
function moveTags(
  out: Record<string, string>,
  keys: readonly string[],
  old: { pictures: Map<number, MapEntry>; voices: Map<number, MapEntry> },
  shot: GuideShot,
): boolean {
  const subject = renumber(
    old.pictures,
    shot.pictures.map((p) => ({ kind: KIND_WORD[p.kind] ?? 'the reference', name: p.name })),
  );
  const audio = renumber(
    old.voices,
    shot.voices.map((v) => ({ kind: 'the voice', name: voiceLabel(v) })),
  );
  let moved = false;
  for (const key of keys) {
    const text = out[key];
    if (!text) continue;
    const fixed = text
      .replace(TAG, (tag, n: string) => {
        const to = subject.get(Number(n));
        if (to === undefined || to === Number(n)) return tag;
        // Off the shot: name it, so the warning says which reference the words still describe.
        if (to > shot.pictures.length) return `<Removed: ${old.pictures.get(Number(n))!.name}>`;
        return `<Subject ${to}>`;
      })
      .replace(AUDIO, (tag, n: string) => {
        const to = audio.get(Number(n));
        if (to === undefined || to === Number(n)) return tag;
        if (to > shot.voices.length)
          return `<Removed: ${old.voices.get(Number(n))!.name.replace(/^of /, '')}>`;
        return `<Audio ${to}>`;
      });
    if (fixed === text) continue;
    out[key] = fixed;
    moved = true;
  }
  return moved;
}

const sameMap = (a: Map<number, MapEntry>, b: MapEntry[]) =>
  a.size === b.length &&
  b.every((e, i) => {
    const o = a.get(i + 1);
    return !!o && o.kind === e.kind && norm(o.name) === norm(e.name);
  });

/**
 * Makes a saved prompt fit its shot as it is now: the studio's lines are written again, tags
 * follow their asset to its new slot, and each look comes from the library. The filmmaker's and
 * the model's own words are never changed. A prompt in the first layout, or one whose studio
 * lines were written by hand, only gets what is safe.
 */
export function repairPrompt(
  sections: Record<string, string> | null,
  shot: GuideShot,
): { sections: Record<string, string> | null; repairs: PromptRepair[] } {
  if (!sections || isLegacyPrompt(sections) || !Object.values(sections).some((v) => v.trim()))
    return { sections, repairs: [] };
  const repairs: PromptRepair[] = [];
  const out = { ...sections };

  if (promptLayout(sections) === 'r2v') {
    const fresh = studioSections(shot).subjects;
    const old = readSubjects(sections.subjects ?? '');
    if (!old || norm(sections.subjects ?? '') === norm(fresh)) return { sections, repairs };
    const now = [
      ...shot.pictures.map((p) => ({ kind: KIND_WORD[p.kind] ?? 'the reference', name: p.name })),
    ];
    const voicesNow = shot.voices.map((v) => ({ kind: 'the voice', name: voiceLabel(v) }));
    if (sameMap(old.pictures, now) && sameMap(old.voices, voicesNow)) {
      repairs.push('EXACT_WORDS');
    } else {
      if (moveTags(out, LLM_SECTIONS, old, shot)) repairs.push('TAGS_RENUMBERED');
      repairs.push('OPENING_LINE');
    }
    out.subjects = fresh;
    return { sections: out, repairs };
  }

  const studio = paragraphSections(shot);
  const old = readRefmap(sections.refmap ?? '');
  if (old && norm(sections.refmap!) !== norm(studio.refmap)) {
    if (moveTags(out, PARAGRAPH_LLM, old, shot)) repairs.push('TAGS_RENUMBERED');
    out.refmap = studio.refmap;
    repairs.push('OPENING_LINE');
  }
  const words = withLibraryIdentity(out, shot.pictures)!;
  if (words !== out) repairs.push('EXACT_WORDS');
  return repairs.length ? { sections: words, repairs } : { sections, repairs };
}

/** Problems a fresh prompt puts right, once the repairs above couldn't. */
export const NEEDS_NEW_PROMPT = new Set([
  'REMOVED_REF',
  'UNKNOWN_SUBJECT',
  'UNKNOWN_AUDIO',
  'UNTAGGED_REF',
  'REF_ORDER_MISMATCH',
  'IDENTITY_MISMATCH',
]);

// ---------- Checks ----------

export type GuideIssue = {
  code: string;
  message: string;
  /** The section it was found in, when there is one. */
  section?: string;
  /** The words it points at, shortened. */
  excerpt?: string;
};

export type GuideCheck = { problems: GuideIssue[]; warnings: GuideIssue[] };

/** Action-slot checks that are worth one automatic rewrite when the LLM breaks them. */
export const REWRITE_CODES = new Set([
  'REMOVED_REF',
  'UNKNOWN_SUBJECT',
  'UNKNOWN_AUDIO',
  'UNTAGGED_REF',
  'IDENTITY_MISMATCH',
  'ACTION_COLON',
  'ACTION_DASH',
  'UNTAGGED_PRONOUN',
  'MIXED_DETAILS',
  'SCENERY_IN_ACTION',
  'ACTION_TWICE',
  'TIMELINE_GAPS',
  'SHORT_BEATS',
  'BAN_LIST',
  'PLACE_NOT_SHOWN',
  'SHOT_LAYOUT',
  'MULTI_SHOT',
  'RETENTION_MISSING',
  'NO_MUSIC_FIELD',
  'SUMMARY_TYPE',
  'CAMERA_MOVE',
  'DESCRIPTION_LENGTH',
  'HELD_TIME',
  'LONG_LINES',
  'SIDES_MISSING',
  'CUTS_MISSING',
  'CUT_TIMES',
  'CUT_PACE',
  'PROMPT_TOO_LONG',
  'CLOTHES_MISMATCH',
  'VOICE_NOT_USED',
]);

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const cut = (s: string, n = 90) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Splits text into sentences, keeping tags and decimals whole. */
export function sentences(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => line.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=[A-Z0-9<"“(])/))
    .map((s) => s.trim())
    .filter(Boolean);
}

const TAG = /<Subject\s+(\d+)>/gi;
const AUDIO = /<Audio\s+(\d+)>/gi;
const PRONOUN = /\b(he|she|it|they|him|them)\b/i;
/**
 * The same for H3's layout, which also describes the clip, the light and things: "It is cut with
 * hard cuts", "the weight lands on them". Only a word that stands for someone counts there, or an
 * "it" or "they" that opens a sentence and does something.
 */
const SOMEONE =
  /\b([Hh]e|[Ss]he|[Hh]im)\b|^(It|They)\b(?! (?:is|are|was|were|has|have|plays?|runs?|opens?|ends?|starts?|stays?|looks?|feels?|lasts?|unfolds?)\b)/;
const LOOK_WORDS =
  /\b(red|blue|green|gr[ae]y|black|white|brown|amber|crimson|gold(en)?|silver|slate|olive|pink|purple|yellow|orange|hair|freckles|scar|jacket|hoodie|coat|shirt|t-shirt|jeans|trousers|pants|sneakers|boots|dress|skirt|scarf|cloak|armou?r|uniform)\b/i;
const SCENERY =
  /\b(building|buildings|sky|skyline|street|streets|city|cityscape|clouds?|trees?|forest|road|alley|horizon|plaza|landscape|weather|rain|snow|fog|mist|sunset|sunrise|moon|stars)\b/i;
const CUTS = /\b(cut to|cuts to|smash cut|hard cut|next shot|shot 2)\b|\[shot (?:[2-9]|\d{2,})\]/i;
/** H3's camera vocabulary, written as an action ("the camera pushes in"). */
const CAMERA_MOVES =
  /\b(zoom(?:s|ing)? (?:in|out)|push(?:es|ing)? in|pull(?:s|ing)? out|pan(?:s|ning)? (?:left|right)|truck(?:s|ing)? (?:left|right)|tilt(?:s|ing)? (?:up|down)|pedestal(?:s|ing)? (?:up|down)|arc shot|tracking shot|static shot|shak(?:e|es|ing) (?:slightly|strongly)|pov|roll(?:s|ing)? (?:clockwise|counterclockwise))\b/i;
const PICTURE_MARKERS = /^(fully_preserved|partially_preserved|attribute_transfer|weak_reference)$/;
const AUDIO_MARKERS = /^(fully_copy|partially_copy|reference|weak_reference)$/;
/** Says where in the frame someone is or which way they face: "on the left half", "facing right". */
const FRAME_SIDE =
  /\b(?:(?:left|right)(?:[- ]hand)? (?:half|side|edge|third|part|corner|of (?:the )?frame)|(?:frame|screen)[- ](?:left|right)|(?:on|to|at|from|toward|towards|facing|faces|looks|looking) (?:the )?(?:far |lower |upper )?(?:left|right)(?! (?:hand|arm|foot|leg|knee|shoulder|elbow|eye|ear|now|away|behind|after|before)\b))\b/i;

/** Dialogue, language tags and cut times, which may use colons and dashes by design. */
const plainText = (s: string) =>
  s
    .replace(/:\s*(?=<d>)/g, ', ')
    .replace(/<d>[\s\S]*?<\/d>/g, '')
    .replace(/<(?:cutoff|scenetrans)>/g, '')
    .replace(/\d{1,2}:\d{2}(?:\.\d+)?/g, '');
const TIME_RANGE =
  /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\s*(?:to|–|—|-)\s*(\d+(?:\.\d+)?)\s*(?:s\b|sec|secs|seconds)/gi;

/** One moment: "at 0.5 seconds", "after 2 s". */
const MOMENT =
  /\b(?:at|after|by|from)\s+(?:about\s+|around\s+)?(\d+(?:\.\d+)?)\s*(?:s\b|sec|seconds?)/gi;
/** The most words a second that still sound natural. */
export const WORDS_A_SECOND = 3;
const tenths = (n: number) => `${Math.round(n * 10) / 10}`;

/** Words in the prompt's spoken lines. */
const spokenWords = (text: string) =>
  [...text.matchAll(/<d>([\s\S]*?)<\/d>/g)]
    // Not the language tag, as in [English].
    .map(
      (m) => m[1]!.replace(/\[[^\]]*\]/g, '').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0,
    )
    .reduce((a, b) => a + b, 0);

/**
 * Which picture a "<Subject N> is ..." statement describes, by name ("the character Kai") or by
 * the start of its exact words. Undefined when it names none of them.
 */
function whoIs(text: string, pictures: GuideRef[]): number | undefined {
  const t = norm(text).replace(
    /^(the|a|an)\s+(character|costume|place|prop|layout|reference)\s+/,
    '',
  );
  let best: { i: number; len: number } | undefined;
  pictures.forEach((p, i) => {
    const name = norm(p.name);
    const words = norm(p.exact_words).slice(0, 40);
    const byName = name && t.startsWith(name) && !/[a-z0-9]/.test(t.charAt(name.length));
    const byWords = words.length >= 12 && t.startsWith(words);
    const hits = [byName ? name : '', byWords ? words : ''].filter(Boolean);
    for (const k of hits) if (!best || k.length > best.len) best = { i, len: k.length };
  });
  return best?.i;
}

/**
 * Checks a shot prompt against the guide. Problems stop a render; warnings show but let it
 * run. A shot with no prompt sections gets no prompt checks (preflight refuses to render it).
 */
export function checkPrompt(
  sections: Record<string, string> | null | undefined,
  shot: GuideShot,
): GuideCheck {
  const problems: GuideIssue[] = [];
  const warnings: GuideIssue[] = [];
  if (!sections || !Object.values(sections).some((v) => v.trim())) return { problems, warnings };
  const layout = promptLayout(sections);
  const legacy = layout === 'legacy';
  const r2v = layout === 'r2v';
  const full = joinPromptSections(sections);
  const actionKey = legacy ? 'timeline' : r2v ? 'description' : 'action';
  const action = r2v ? plainText(sections.description ?? '') : (sections[actionKey] ?? '');

  // Identity: every picture's exact words, unchanged.
  const fullNorm = norm(full);
  shot.pictures.forEach((p, i) => {
    if (!p.exact_words.trim()) {
      warnings.push({
        code: 'NO_EXACT_WORDS',
        message: `${p.name} has no exact words in the library, so nothing locks its look. Add them in the Library.`,
      });
    } else if (!fullNorm.includes(norm(p.exact_words))) {
      problems.push({
        code: 'IDENTITY_MISMATCH',
        section: legacy ? 'characters' : r2v ? 'subjects' : 'identity',
        message: `The prompt doesn't carry ${p.name}'s exact words unchanged (<Subject ${i + 1}>). Retyped looks drift. Press Write it again: the new layout takes each look from the library automatically.`,
      });
    }
  });

  // Labels: every tag has a file, every file has a tag.
  const used = new Set<number>();
  for (const m of full.matchAll(TAG)) used.add(Number(m[1]));
  const audios = new Set<number>();
  for (const m of full.matchAll(AUDIO)) audios.add(Number(m[1]));
  for (const n of [...used].sort((a, b) => a - b)) {
    if (n < 1 || n > shot.pictures.length)
      problems.push({
        code: 'UNKNOWN_SUBJECT',
        message: `The prompt names <Subject ${n}>, but the shot loads ${shot.pictures.length} picture${shot.pictures.length === 1 ? '' : 's'}.`,
      });
  }
  for (const n of [...audios].sort((a, b) => a - b)) {
    if (n < 1 || n > shot.voices.length)
      problems.push({
        code: 'UNKNOWN_AUDIO',
        message: `The prompt names <Audio ${n}>, but the shot loads ${shot.voices.length} voice${shot.voices.length === 1 ? '' : 's'}.`,
      });
  }
  // References taken off the shot that the words still describe.
  const removed = [...new Set([...full.matchAll(/<Removed: ([^>]+)>/g)].map((m) => m[1]!))];
  for (const name of removed)
    problems.push({
      code: 'REMOVED_REF',
      message: `The prompt still describes ${name}, which was taken off the shot. Write the prompt again without it.`,
    });
  // Each "<Subject N> is ..." must describe the picture the job sends in slot N.
  for (const m of full.matchAll(/<Subject\s+(\d+)>\s+is\s+([^<]+)/gi)) {
    const n = Number(m[1]);
    const said = whoIs(m[2]!, shot.pictures);
    const sent = shot.pictures[n - 1];
    if (said === undefined || !sent || said === n - 1) continue;
    const key = `REF_ORDER:${n}`;
    if (problems.some((p) => p.excerpt === key)) continue;
    problems.push({
      code: 'REF_ORDER_MISMATCH',
      excerpt: key,
      message: `The prompt says <Subject ${n}> is ${shot.pictures[said]!.name}, but picture slot ${n} sends ${sent.name}. Write the prompt again so each tag matches its slot.`,
    });
  }
  for (const p of problems) if (p.excerpt?.startsWith('REF_ORDER:')) delete p.excerpt;
  const untagged = shot.pictures.map((p, i) => ({ p, n: i + 1 })).filter((x) => !used.has(x.n));
  if (untagged.length)
    problems.push({
      code: 'UNTAGGED_REF',
      message: `Unlabelled reference${untagged.length === 1 ? '' : 's'}: ${untagged.map((x) => `${x.p.name} (<Subject ${x.n}>)`).join(', ')}. Name each one's job with its tag, or unlabelled references blur together.`,
    });

  // Clothes come from each subject's picture, so the words may only name what it shows.
  if (!legacy) problems.push(...clothesChecks(sections, shot));

  // Action slot rules, from the filmmaker's own H3 tests.
  if (action.trim()) {
    const actionSentences = sentences(action);
    const colon = actionSentences.find((s) => /:/.test(s.replace(/\d:\d/g, '')));
    if (colon)
      warnings.push({
        code: 'ACTION_COLON',
        section: actionKey,
        excerpt: cut(colon),
        message: 'A colon in the action splits a subject from what it does. Write plain sentences.',
      });
    const dash = actionSentences.find((s) =>
      /(\s[-–—]\s|[–—])/.test(s.replace(/\d\s*(?:s|sec|secs|seconds)?\s*[-–—]\s*\d/gi, '')),
    );
    if (dash)
      warnings.push({
        code: 'ACTION_DASH',
        section: actionKey,
        excerpt: cut(dash),
        message: 'A dash in the action splits a subject from what it does. Use a new sentence.',
      });
    // A pronoun is untagged when no tag comes before it in its sentence.
    const pronouns = r2v ? SOMEONE : PRONOUN;
    const pronoun = actionSentences.find((s) => {
      const at = s.search(pronouns);
      if (at < 0) return false;
      const tag = s.search(/<Subject\s+\d+>/i);
      return tag < 0 || tag > at;
    });
    if (pronoun)
      warnings.push({
        code: 'UNTAGGED_PRONOUN',
        section: actionKey,
        excerpt: cut(pronoun),
        message: `"${pronouns.exec(pronoun)![0]}" with no <Subject N> tag. Re-tag the subject every time it is mentioned.`,
      });
    const mixed = actionSentences.find((s) => {
      // A place in the sentence has no look to mix up with someone's.
      const tags = new Set(
        [...s.matchAll(TAG)]
          .map((m) => m[1])
          .filter((n) => shot.pictures[Number(n) - 1]?.kind !== 'scene'),
      );
      return tags.size >= 2 && LOOK_WORDS.test(s);
    });
    if (mixed)
      warnings.push({
        code: 'MIXED_DETAILS',
        section: actionKey,
        excerpt: cut(mixed),
        message: `Looks of one subject ("${LOOK_WORDS.exec(mixed)![0]}") in a sentence about two. Keep each subject's details in its own sentence.`,
      });
    // The current layout's description sets the place on purpose; the place has its own field
    // only in the older layouts.
    const scenery = r2v ? undefined : actionSentences.find((s) => SCENERY.test(s));
    if (scenery)
      warnings.push({
        code: 'SCENERY_IN_ACTION',
        section: actionKey,
        excerpt: cut(scenery),
        message: `Scenery ("${SCENERY.exec(scenery)![0]}") in the action. Describe what the actors do; scenery belongs in the look and the place reference.`,
      });
  }
  if (/strict order of actions/i.test(full))
    warnings.push({
      code: 'ACTION_TWICE',
      message:
        'The action is written twice (timeline and a strict order list). Two versions of one action compete; keep one.',
    });

  const held = shot.held ?? { start_s: 0, end_s: 0 };
  /** The clip H3 makes, with the frames it shares with other takes. */
  const length = shot.duration_s + held.start_s + held.end_s;
  if (held.start_s || held.end_s) {
    const from = held.start_s;
    const to = length - held.end_s;
    const early = [...action.matchAll(MOMENT)].find((m) => {
      const t = Number(m[1]);
      return t > 0 && (t < from || t > to);
    });
    if (early)
      warnings.push({
        code: 'HELD_TIME',
        section: actionKey,
        excerpt: early[0],
        message: `That moment is in the part that is already filmed, so nothing new can happen there. Times count from the start of the clip; this shot's own part runs from ${tenths(from)} to ${tenths(to)} seconds.`,
      });
    const words = spokenWords(full);
    const most = Math.floor(shot.duration_s * WORDS_A_SECOND);
    if (words > most)
      warnings.push({
        code: 'LONG_LINES',
        message: `${words} spoken words in ${tenths(shot.duration_s)} new seconds. About ${most} fit, and the shared frames can't hold any. Shorten the line, or make the shot longer.`,
      });
  }

  // Time ranges, when the prompt uses them, cover the whole shot.
  const ranges = [...action.matchAll(TIME_RANGE)].map((m) => [Number(m[1]), Number(m[2])] as const);
  if (ranges.length >= 2) {
    let gap = ranges[0]![0] > 0.25;
    for (let i = 1; i < ranges.length; i++) {
      if (Math.abs(ranges[i]![0] - ranges[i - 1]![1]) > 0.25) gap = true;
    }
    if (Math.abs(ranges[ranges.length - 1]![1] - length) > 0.5) gap = true;
    if (gap)
      warnings.push({
        code: 'TIMELINE_GAPS',
        section: actionKey,
        message: `The time ranges don't run from 0 to ${tenths(length)} seconds without gaps.`,
      });
  }

  // Short time ranges render as separate shots: a 6-second clip becomes a montage.
  const short = ranges.find(([a, b]) => b - a < 2);
  if (short)
    warnings.push({
      code: 'SHORT_BEATS',
      section: actionKey,
      excerpt: `${short[0]} to ${short[1]} seconds`,
      message:
        'A time range under 2 seconds. H3 renders each range as its own shot, so short ranges turn the clip into a montage of cuts. Write one continuous take; keep ranges for power effects, 2 seconds or longer.',
    });

  // A list of things to avoid can bring them in; say what should be there instead.
  // The lines the studio hands the writer to start from say "not" themselves.
  const negative = ((r2v ? sections.retention : sections.negative) ?? '').replace(
    /,? not (?:from )?the (?:sheet|reference picture)\b|\bwithout copying\b/gi,
    '',
  );
  const bans = negative.match(/\b(no|not|never|without|avoid|don't|doesn't)\b/gi) ?? [];
  if (bans.length >= 3)
    warnings.push({
      code: 'BAN_LIST',
      section: r2v ? 'retention' : 'negative',
      excerpt: cut(negative),
      message: `${bans.length} "no ..." phrases. Lists of things to avoid can bring them in; say what must stay the same instead, like "the face of <Subject 1> matches the reference throughout".`,
    });

  // A place reference pulls the whole background toward its picture, so the shot must use it.
  if (!legacy) {
    const body = (r2v ? ['description', 'soundscape'] : ['action', 'camera', 'look', 'sound'])
      .map((k) => sections[k] ?? '')
      .join(' ');
    shot.pictures.forEach((p, i) => {
      if (p.kind !== 'scene') return;
      if (new RegExp(`<Subject\\s+${i + 1}>`, 'i').test(body)) return;
      warnings.push({
        code: 'PLACE_NOT_SHOWN',
        message: `The place ${p.name} (<Subject ${i + 1}>) is loaded, but the camera and look never put the shot there. Its picture will take over the background. If the camera sees that place, name it with its tag; if not, take it off the shot.`,
      });
    });
  }

  if (r2v) r2vChecks(sections, shot, warnings);
  if (full.length > 7000)
    warnings.push({
      code: 'PROMPT_TOO_LONG',
      message: `The prompt is ${full.length.toLocaleString('en-US')} characters, over H3's 7,000.`,
    });

  // H3's layout tags every spoken line, so quotes there are on-screen text.
  const speaks = !r2v || /<d>/i.test(full);
  const missing = soundChecks(sections, shot, r2v, warnings);
  const voice = speaks && !missing ? voiceWarning(shot, full) : undefined;
  if (voice) warnings.push(voice);

  // Length rules.
  const characters = shot.pictures.filter((p) => p.kind === 'character').length;
  if (characters === 1 && shot.duration_s >= 10)
    warnings.push({
      code: 'LONG_SINGLE',
      message: `A single-character shot of ${shot.duration_s} seconds. Keep these under 10 seconds.`,
    });
  if (characters >= 2 && !hasCuts(shot) && CUTS.test(full))
    warnings.push({
      code: 'MULTI_CUT',
      message:
        'Two or more characters and a cut in the same clip. Give the two-character shot its own render.',
    });
  if (shot.duration_s >= 13)
    warnings.push({
      code: 'LONG_CLIP',
      message: `A ${shot.duration_s}-second clip. Long clips are unreliable for key actions; put the key action in its own shorter shot.`,
    });

  return { problems, warnings };
}

/** A character is heard while their own voice stays in the library. */
export const lackedVoice = (names: string[]): GuideIssue => ({
  code: 'SOUND_WITHOUT_VOICE',
  message: `${nameList(names)} ${names.length === 1 ? 'is' : 'are'} heard in this shot, but the voice linked in the library isn't on it, so H3 makes one up. A scream, a laugh or a thought needs it as much as a spoken line. Add the voice of ${nameList(names)} to the shot, then write the prompt again.`,
});

/**
 * Everyone who is heard, in a line or any other sound, has their voice on the shot, and the prompt
 * says to use it. Returns whether a voice is missing.
 */
function soundChecks(
  sections: Record<string, string>,
  shot: GuideShot,
  r2v: boolean,
  warnings: GuideIssue[],
): boolean {
  const text = r2v
    ? [sections.description, sections.soundscape].filter(Boolean).join('\n')
    : Object.entries(sections)
        .filter(([k]) => !['refmap', 'identity', 'characters', 'props'].includes(k))
        .map(([, v]) => v)
        .join('\n');
  const heard = heardIn(
    text,
    shot.pictures.map((p) => ({ person: p.kind === 'character', voiced: !!p.voice, seen: true })),
  );
  const missing: string[] = [];
  for (const [i, words] of heard) {
    const { name, voice } = shot.pictures[i]!;
    const at = shot.voices.findIndex((v) => v.name === voice);
    if (at < 0) missing.push(name);
    else if (r2v && !new RegExp(`<Audio\\s+${at + 1}>`, 'i').test(text))
      warnings.push({
        code: 'VOICE_NOT_USED',
        section: 'description',
        excerpt: words,
        message: `<Subject ${i + 1}> is heard (${words}), but the description never says it is in the voice of ${name}. Write it where the sound happens, like "<Subject ${i + 1}> screams in the voice referenced from <Audio ${at + 1}>".`,
      });
  }
  if (missing.length) warnings.push(lackedVoice(missing));
  return missing.length > 0;
}

/** Garments the prompt puts on someone that their library look doesn't have. */
function clothesChecks(sections: Record<string, string>, shot: GuideShot): GuideIssue[] {
  const look = (kind: string) =>
    shot.pictures.filter((p) => p.kind === kind).map((p) => p.exact_words);
  const skip = new Set<number>();
  const looks = new Map<number, string>();
  let also = look('costume').join(' ');
  shot.pictures.forEach((p, i) => {
    if (p.kind === 'character') looks.set(i + 1, p.exact_words);
    // Hands go into the pockets of whatever their owner wears.
    else if (bodyOf(p, shot.pictures))
      looks.set(i + 1, [p.exact_words, ...look('character')].join(' '));
    else {
      skip.add(i + 1);
      if (p.kind === 'prop') also += ` ${p.exact_words}`;
    }
  });
  const found = new Map<number, { words: string[]; section: string }>();
  for (const [section, text] of Object.entries(sections)) {
    if (['subjects', 'refmap', 'identity'].includes(section)) continue;
    for (const { tag, words } of clothesOff(text, looks, { also, skip })) {
      const had = found.get(tag);
      if (had) had.words.push(...words.filter((w) => !had.words.includes(w)));
      else found.set(tag, { words, section });
    }
  }
  return [...found].map(([tag, { words, section }]) => ({
    code: 'CLOTHES_MISMATCH',
    section,
    excerpt: cut(words.join(', ')),
    message: `The prompt puts clothes on ${shot.pictures[tag - 1]!.name} (<Subject ${tag}>) that their library picture doesn't show, so the look drifts from shot to shot. Leave clothes out of the prompt; the picture brings them.`,
  }));
}

/** A quoted line that stands on its own, like: He says: 'It broke. Sorry.' Not a 'quoted' word. */
const SPOKEN =
  /(?:^|[:,.!?\u2014]\s+)['"\u2018\u201c](?=\S)[^\n]*?[.?!,\u2026]['"\u2019\u201d](?=[\s.,;)]|$)/;

/**
 * Says when a shot speaks but doesn't load a voice for everyone. H3 makes up a voice it isn't
 * given, and a new one in every take. `text` is the prompt, or the description before there is one.
 */
export function voiceWarning(
  shot: Pick<GuideShot, 'voices'>,
  text: string,
): GuideIssue | undefined {
  if (!/<d>/i.test(text) && !SPOKEN.test(text)) return undefined;
  const have = shot.voices.length;
  if (!have)
    return {
      code: 'NO_VOICE',
      message:
        'This shot has a spoken line but loads no voice, so H3 makes one up and it changes with every take. Add the speaker’s voice to the shot.',
    };
  const speakers = new Set([...text.matchAll(/\((S\d+)\)/g)].map((m) => m[1])).size;
  if (speakers > have)
    return {
      code: 'FEW_VOICES',
      message: `${speakers} people speak in this shot but it loads ${have} voice${have === 1 ? '' : 's'}, so H3 makes up the rest. Add a voice for each speaker.`,
    };
  return undefined;
}

const hasCuts = (shot: GuideShot) => !!shot.style && shot.style !== 'take';

/** A clip with cuts: every view after the first opens with its time, in order and at a fair pace. */
function cutChecks(description: string, shot: GuideShot, warnings: GuideIssue[]) {
  const views = clipViews(description);
  const add = (code: string, message: string) =>
    warnings.push({ code, section: 'description', message });
  if (views.length < 2)
    return add(
      'CUTS_MISSING',
      'This clip should have timed cuts inside, but its prompt has a single view. Write the prompt again, or set the shot to one take.',
    );
  const { start_s: from, end_s: tail } = shot.held ?? { start_s: 0, end_s: 0 };
  const length = shot.duration_s + from + tail;
  const starts = views.map((v, i) => (i ? v.at : 0));
  const inOrder = starts.every(
    (at, i) =>
      views[i]!.number === i + 1 &&
      at !== null &&
      (!i || (at > (starts[i - 1] ?? 0) && at >= from && at < length - tail)),
  );
  if (!inOrder)
    return add(
      'CUT_TIMES',
      `Each view after [Shot 1] opens with its own time, in order and inside the clip, which runs ${tenths(length)} seconds. Write them like "[Shot 2] At 00:01.300, the camera cuts to a close-up".`,
    );
  const times = [...(starts as number[]), length];
  const each = times.slice(1).map((t, i) => t - times[i]!);
  const { min, max } = VIEW_SECONDS[shot.style === 'action' ? 'action' : 'cuts'];
  const off = each.findIndex((s) => s < min - 0.01 || s > max + 0.01);
  // A long view plays fine and may be the card's own, so it is only pointed out.
  if (off >= 0)
    add(
      each[off]! < min ? 'CUT_PACE' : 'CUT_LONG',
      `[Shot ${off + 1}] lasts ${tenths(each[off]!)} seconds. ${shot.style === 'action' ? 'In an action clip each view lasts about 1.2 seconds' : 'In a clip like this each view lasts about 2 to 4 seconds'}, so ${each[off]! < min ? 'give it more time or leave it out' : 'cut sooner or add a view'}.`,
    );
}

/** The official layout's own rules: fields, retention markers, music and camera words. */
function r2vChecks(sections: Record<string, string>, shot: GuideShot, warnings: GuideIssue[]) {
  const description = sections.description ?? '';
  if (description.trim()) {
    const at = description.search(/\[Shot 1\]/i);
    if (at < 0 || !description.slice(0, at).trim())
      warnings.push({
        code: 'SHOT_LAYOUT',
        section: 'description',
        message:
          'detailed_description opens with one or two sentences on the style, then [Shot 1]. Write it that way.',
      });
    const more = /\[Shot (?:[2-9]|\d{2,})\]/i.exec(description);
    if (hasCuts(shot)) cutChecks(description, shot, warnings);
    else if (more)
      warnings.push({
        code: 'MULTI_SHOT',
        section: 'description',
        excerpt: more[0],
        message: `${more[0]} starts a second shot, and H3 cuts there. This shot is one continuous take: keep everything in [Shot 1] and move the camera instead, or set the shot to cuts inside.`,
      });
    if (!CAMERA_MOVES.test(description))
      warnings.push({
        code: 'CAMERA_MOVE',
        section: 'description',
        message:
          'No camera move in H3\'s words. Write one as an action, like "the camera pushes in with small amplitude at slow speed" or "the camera holds a static shot".',
      });
    // Without sides H3 lets people trade places as the camera moves.
    const people = shot.pictures.filter((p) => p.kind === 'character').length;
    if (people >= 2 && !FRAME_SIDE.test(description))
      warnings.push({
        code: 'SIDES_MISSING',
        section: 'description',
        message:
          'Two or more people, and nothing says who is on which side, so H3 can swap them. Say who is on the left half of the frame, who is on the right half and which way each one faces, and that the camera stays on the same side of them.',
      });
    const words = description.split(/\s+/).filter(Boolean).length;
    const [least, most] = shot.carded || hasCuts(shot) ? [90, 650] : [200, 650];
    if (words < least || words > most)
      warnings.push({
        code: 'DESCRIPTION_LENGTH',
        section: 'description',
        message: hasCuts(shot)
          ? `detailed_description is ${words} words. A clip with cuts reads best at about 50 to 80 words for each view, up to 650 in all.`
          : shot.carded
            ? `detailed_description is ${words} words. A shot with a card reads best at about 120 to 220: the framing, the light, then each action once.`
            : `detailed_description is ${words} words. H3's guide asks for about 350 to 500: the composition, each subject's look and place in the frame, the light, the action, the camera and the sound.`,
      });
  }

  // One retention line, with a valid marker, for every reference the shot loads.
  const marked = new Map<string, string>();
  for (const line of (sections.retention ?? '').split(/\n+/)) {
    const m = /^\s*<(Subject|Audio)\s+(\d+)>[^:]*:\s*([a-z_]+)/i.exec(line);
    if (m) marked.set(`${m[1]!.toLowerCase()} ${m[2]}`, m[3]!.toLowerCase());
  }
  const missing: string[] = [];
  shot.pictures.forEach((_, i) => {
    const m = marked.get(`subject ${i + 1}`);
    if (!m || !PICTURE_MARKERS.test(m)) missing.push(`<Subject ${i + 1}>`);
  });
  shot.voices.forEach((_, i) => {
    const m = marked.get(`audio ${i + 1}`);
    if (!m || !AUDIO_MARKERS.test(m)) missing.push(`<Audio ${i + 1}>`);
  });
  if (missing.length)
    warnings.push({
      code: 'RETENTION_MISSING',
      section: 'retention',
      message: `retention_analysis needs one line for ${missing.join(', ')}, each with a marker like "fully_preserved" (pictures) or "reference" (voices).`,
    });

  if (!(sections.music ?? '').trim())
    warnings.push({
      code: 'NO_MUSIC_FIELD',
      section: 'music',
      message:
        'non_diegetic_music is empty, which leaves the score up to H3. Write N/A for no music, or describe the score.',
    });
  if ((sections.summary ?? '').trim() && !/^\s*\[[a-z +]+\]/i.test(sections.summary ?? ''))
    warnings.push({
      code: 'SUMMARY_TYPE',
      section: 'summary',
      message: 'The summary starts with its task type in brackets, like "[reference generation]".',
    });
}

/** What the writer can put right itself. The rest, like a missing voice, is the filmmaker's. */
export const forRewrite = (c: GuideCheck): GuideCheck => {
  const mine = (i: GuideIssue) => REWRITE_CODES.has(i.code);
  return { problems: c.problems.filter(mine), warnings: c.warnings.filter(mine) };
};

/** One line per issue, for the LLM or a log. */
export function describeIssues(c: GuideCheck): string {
  return [
    ...c.problems.map((p) => `- Must fix: ${p.message}${p.excerpt ? ` ("${p.excerpt}")` : ''}`),
    ...c.warnings.map((p) => `- Should fix: ${p.message}${p.excerpt ? ` ("${p.excerpt}")` : ''}`),
  ].join('\n');
}
