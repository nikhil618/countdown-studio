/**
 * The studio's asset and prompt guide as code: how a shot prompt is laid out, and the checks
 * every prompt must pass before a render is staged or queued.
 *
 * Layout (the guide's slot order): references, identity, action, camera, look, sound,
 * negatives. The studio writes references and identity itself from the shot's refs and each
 * asset's exact words; the cloud LLM writes the rest. Prompts written before this layout
 * (output, look, characters, props, timeline, negative) still join and check.
 */

/** The sections of a shot prompt, in the order they are sent. */
export const H3_SECTIONS = [
  { key: 'refmap', header: 'REFERENCES', by: 'studio' },
  { key: 'identity', header: 'IDENTITY', by: 'studio' },
  { key: 'action', header: 'ACTION', by: 'llm' },
  { key: 'camera', header: 'CAMERA', by: 'llm' },
  { key: 'look', header: 'LOOK', by: 'llm' },
  { key: 'sound', header: 'SOUND', by: 'llm' },
  { key: 'negative', header: 'MUST STAY THE SAME', by: 'llm' },
] as const;
export type H3SectionKey = (typeof H3_SECTIONS)[number]['key'];

/** The sections the LLM fills. */
export const LLM_SECTIONS = H3_SECTIONS.filter((s) => s.by === 'llm').map((s) => s.key);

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
const GUIDE_ONLY = ['refmap', 'identity', 'action', 'camera', 'sound'];

/** True when the sections use the older six-section layout. */
export function isLegacyPrompt(sections: Record<string, string> | null | undefined): boolean {
  if (!sections) return false;
  const filled = (k: string) => !!sections[k]?.trim();
  return LEGACY_ONLY.some(filled) && !GUIDE_ONLY.some(filled);
}

/** The section list a prompt uses, for showing and editing it. */
export function sectionsFor(
  sections: Record<string, string> | null | undefined,
): readonly { key: string; header: string }[] {
  return isLegacyPrompt(sections) ? LEGACY_H3_SECTIONS : H3_SECTIONS;
}

/**
 * Joins prompt sections into the text sent to the workflow. Guide prompts go as plain
 * paragraphs, the way H3 reads them; older prompts keep their bracketed headers. Unknown keys
 * follow, in order.
 */
export function joinPromptSections(sections: Record<string, string> | null): string {
  if (!sections) return '';
  const legacy = isLegacyPrompt(sections);
  const list = legacy ? LEGACY_H3_SECTIONS : H3_SECTIONS;
  const known: string[] = list.map((s) => s.key);
  const parts: string[] = [];
  for (const s of list) {
    const t = sections[s.key]?.trim();
    if (t) parts.push(legacy ? `[${s.header}]\n${t}` : t);
  }
  for (const [k, v] of Object.entries(sections)) {
    if (!known.includes(k) && v.trim()) parts.push(v.trim());
  }
  return parts.join('\n\n');
}

// ---------- References and identity, written by the studio ----------

export type GuideRef = {
  name: string;
  kind: string;
  /** The asset's exact words; empty when it has none yet. */
  exact_words: string;
};

export type GuideShot = {
  duration_s: number;
  frame_shape: string;
  /** Picture refs in load order: the first is <Subject 1>. */
  pictures: GuideRef[];
  /** Voice refs in load order: the first is <Audio 1>. */
  voices: { name: string }[];
};

const KIND_WORD: Record<string, string> = {
  character: 'the character',
  costume: 'the costume',
  scene: 'the place',
  prop: 'the prop',
  layout: 'the layout',
};

const sentence = (s: string) => {
  const t = s.trim().replace(/\s+/g, ' ');
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

/** The reference map and identity paragraphs for a shot, from its refs. */
export function studioSections(shot: GuideShot): { refmap: string; identity: string } {
  const secs = Number.isInteger(shot.duration_s) ? shot.duration_s : shot.duration_s.toFixed(1);
  const map = [`Create a ${secs}-second ${shot.frame_shape} video.`];
  shot.pictures.forEach((p, i) =>
    map.push(`<Subject ${i + 1}> is ${KIND_WORD[p.kind] ?? 'the reference'} ${p.name}.`),
  );
  shot.voices.forEach((v, i) => map.push(`<Audio ${i + 1}> is the voice ${v.name}.`));
  if (shot.pictures.length)
    map.push(
      'Use the references only for how each one looks, not for pose, framing or background.',
    );
  return { refmap: map.join(' '), identity: identityFor(shot.pictures) };
}

/** The identity paragraph: each picture's exact words from the library, in slot order. */
export function identityFor(pictures: Pick<GuideRef, 'exact_words'>[]): string {
  return pictures
    .map((p, i) => (p.exact_words.trim() ? `<Subject ${i + 1}> is ${sentence(p.exact_words)}` : ''))
    .filter(Boolean)
    .join(' ');
}

/**
 * A guide-layout prompt with its identity paragraph rebuilt from the library as it is now.
 * Identity belongs to the library, so exact words saved or changed after the prompt was
 * written still reach the render. Older-layout prompts come back unchanged.
 */
export function withLibraryIdentity(
  sections: Record<string, string> | null,
  pictures: Pick<GuideRef, 'exact_words'>[],
): Record<string, string> | null {
  if (!sections || isLegacyPrompt(sections)) return sections;
  if (!Object.values(sections).some((v) => v.trim())) return sections;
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

/**
 * Makes a saved prompt fit its shot as it is now: the opening line and reference map are written
 * again, tags follow their asset to its new slot, and identity comes from the library. The
 * filmmaker's and the model's own words are never changed. A prompt in the older layout, or
 * one whose reference map was written by hand, only gets what is safe.
 */
export function repairPrompt(
  sections: Record<string, string> | null,
  shot: GuideShot,
): { sections: Record<string, string> | null; repairs: PromptRepair[] } {
  if (!sections || isLegacyPrompt(sections) || !Object.values(sections).some((v) => v.trim()))
    return { sections, repairs: [] };
  const repairs: PromptRepair[] = [];
  const out = { ...sections };
  const studio = studioSections(shot);
  const old = readRefmap(sections.refmap ?? '');
  if (old && norm(sections.refmap!) !== norm(studio.refmap)) {
    const subject = renumber(
      old.pictures,
      shot.pictures.map((p) => ({ kind: KIND_WORD[p.kind] ?? 'the reference', name: p.name })),
    );
    const audio = renumber(
      old.voices,
      shot.voices.map((v) => ({ kind: 'the voice', name: v.name })),
    );
    for (const key of LLM_SECTIONS) {
      const text = out[key];
      if (!text) continue;
      const fixed = text
        .replace(TAG, (tag, n: string) => {
          const to = subject.get(Number(n));
          return to === undefined || to === Number(n) ? tag : `<Subject ${to}>`;
        })
        .replace(AUDIO, (tag, n: string) => {
          const to = audio.get(Number(n));
          return to === undefined || to === Number(n) ? tag : `<Audio ${to}>`;
        });
      if (fixed === text) continue;
      out[key] = fixed;
      if (!repairs.includes('TAGS_RENUMBERED')) repairs.push('TAGS_RENUMBERED');
    }
    out.refmap = studio.refmap;
    repairs.push('OPENING_LINE');
  }
  const words = withLibraryIdentity(out, shot.pictures)!;
  if (words !== out) repairs.push('EXACT_WORDS');
  return repairs.length ? { sections: words, repairs } : { sections, repairs };
}

/** Problems a fresh prompt puts right, once the repairs above couldn't. */
export const NEEDS_NEW_PROMPT = new Set([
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
const LOOK_WORDS =
  /\b(red|blue|green|gr[ae]y|black|white|brown|amber|crimson|gold(en)?|silver|slate|olive|pink|purple|yellow|orange|hair|eyes|freckles|scar|jacket|hoodie|coat|shirt|t-shirt|jeans|trousers|pants|sneakers|boots|dress|skirt|scarf|cloak|armou?r|uniform)\b/i;
const SCENERY =
  /\b(building|buildings|sky|skyline|street|streets|city|cityscape|clouds?|trees?|forest|road|alley|horizon|plaza|landscape|weather|rain|snow|fog|mist|sunset|sunrise|moon|stars)\b/i;
const CUTS = /\b(cut to|cuts to|smash cut|hard cut|next shot|\[shot \d+\]|shot 2)\b/i;
const TIME_RANGE =
  /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\s*(?:to|–|—|-)\s*(\d+(?:\.\d+)?)\s*(?:s\b|sec|secs|seconds)/gi;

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
  const legacy = isLegacyPrompt(sections);
  const full = joinPromptSections(sections);
  const actionKey = legacy ? 'timeline' : 'action';
  const action = sections[actionKey] ?? '';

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
        section: legacy ? 'characters' : 'identity',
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
    const pronoun = actionSentences.find((s) => {
      const at = s.search(PRONOUN);
      if (at < 0) return false;
      const tag = s.search(/<Subject\s+\d+>/i);
      return tag < 0 || tag > at;
    });
    if (pronoun)
      warnings.push({
        code: 'UNTAGGED_PRONOUN',
        section: actionKey,
        excerpt: cut(pronoun),
        message: `"${PRONOUN.exec(pronoun)![1]}" with no <Subject N> tag. Re-tag the subject every time it is mentioned.`,
      });
    const mixed = actionSentences.find((s) => {
      const tags = new Set([...s.matchAll(TAG)].map((m) => m[1]));
      return tags.size >= 2 && LOOK_WORDS.test(s);
    });
    if (mixed)
      warnings.push({
        code: 'MIXED_DETAILS',
        section: actionKey,
        excerpt: cut(mixed),
        message: `Looks of one subject ("${LOOK_WORDS.exec(mixed)![0]}") in a sentence about two. Keep each subject's details in its own sentence.`,
      });
    const scenery = actionSentences.find((s) => SCENERY.test(s));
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

  // Time ranges, when the prompt uses them, cover the whole shot.
  const ranges = [...action.matchAll(TIME_RANGE)].map((m) => [Number(m[1]), Number(m[2])] as const);
  if (ranges.length >= 2) {
    let gap = ranges[0]![0] > 0.25;
    for (let i = 1; i < ranges.length; i++) {
      if (Math.abs(ranges[i]![0] - ranges[i - 1]![1]) > 0.25) gap = true;
    }
    if (Math.abs(ranges[ranges.length - 1]![1] - shot.duration_s) > 0.5) gap = true;
    if (gap)
      warnings.push({
        code: 'TIMELINE_GAPS',
        section: actionKey,
        message: `The time ranges don't run from 0 to ${shot.duration_s} seconds without gaps.`,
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
  const negative = sections.negative ?? '';
  const bans = negative.match(/\b(no|not|never|without|avoid|don't|doesn't)\b/gi) ?? [];
  if (bans.length >= 3)
    warnings.push({
      code: 'BAN_LIST',
      section: 'negative',
      excerpt: cut(negative),
      message: `${bans.length} "no ..." phrases. Lists of things to avoid can bring them in; say what must stay the same instead, like "the face of <Subject 1> matches the reference throughout".`,
    });

  // A place reference pulls the whole background toward its picture, so the shot must use it.
  if (!legacy) {
    const body = ['action', 'camera', 'look', 'sound'].map((k) => sections[k] ?? '').join(' ');
    shot.pictures.forEach((p, i) => {
      if (p.kind !== 'scene') return;
      if (new RegExp(`<Subject\\s+${i + 1}>`, 'i').test(body)) return;
      warnings.push({
        code: 'PLACE_NOT_SHOWN',
        message: `The place ${p.name} (<Subject ${i + 1}>) is loaded, but the camera and look never put the shot there. Its picture will take over the background. If the camera sees that place, name it with its tag; if not, take it off the shot.`,
      });
    });
  }

  // Length rules.
  const characters = shot.pictures.filter((p) => p.kind === 'character').length;
  if (characters === 1 && shot.duration_s >= 10)
    warnings.push({
      code: 'LONG_SINGLE',
      message: `A single-character shot of ${shot.duration_s} seconds. Keep these under 10 seconds.`,
    });
  if (characters >= 2 && CUTS.test(full))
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

/** One line per issue, for the LLM or a log. */
export function describeIssues(c: GuideCheck): string {
  return [
    ...c.problems.map((p) => `- Must fix: ${p.message}${p.excerpt ? ` ("${p.excerpt}")` : ''}`),
    ...c.warnings.map((p) => `- Should fix: ${p.message}${p.excerpt ? ` ("${p.excerpt}")` : ''}`),
  ].join('\n');
}
