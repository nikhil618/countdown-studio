/**
 * Clothes come from the library picture a scene uses, never from words made up for one shot. This
 * finds the garments a text puts on someone, so they can be held against that picture's words.
 */

const TAG_AT = /<Subject\s+(\d+)>/gi;

/** Each garment, the words that name it, and the words in a look that cover it. */
const GARMENTS: readonly (readonly [name: RegExp, covers: RegExp])[] = (
  [
    ['jackets?|windbreakers?|bombers?', 'jackets?|windbreakers?|bombers?|blazers?'],
    ['hoodies?|hooded sweatshirts?', 'hoodies?|hooded|sweatshirts?'],
    [
      'sweatshirts?|sweaters?|jumpers?|pullovers?',
      'sweatshirts?|sweaters?|jumpers?|pullovers?|hoodies?',
    ],
    ['cardigans?', 'cardigans?'],
    ['blazers?|suit jackets?|tuxedos?', 'blazers?|suits?|tuxedos?'],
    // "a coat of dust" is not a garment.
    [
      '(?:over|rain|trench |lab )?coat(?! of (?!<))|parkas?|ponchos?',
      '\\w*coats?|parkas?|ponchos?',
    ],
    ['t-?shirts?|tees?|undershirts?|shirts?|blouses?', '\\w*-?shirts?|tees?|blouses?|tops?'],
    ['vests?|waistcoats?', 'vests?|waistcoats?'],
    ['gowns?|dress(?! shoes)', 'gowns?|dress(?:es)?|robes?'],
    ['robes?|cloak|cape', 'robes?|cloaks?|capes?|gowns?'],
    ['skirt', 'skirts?'],
    ['jeans|trousers|slacks|leggings|sweatpants', 'jeans|\\w*pants|trousers|slacks|leggings'],
    ['shorts(?! out)', 'shorts'],
    ['sneakers?|trainers', 'sneakers?|trainers|shoes?'],
    ['boots(?! up)', 'boots?'],
    ['sandals|slippers', 'sandals?|slippers?'],
    ['uniform(?=\\s*(?:[,.;]|$|of |with |and |is |stays ))|suit', '\\w*suits?|uniforms?'],
    ['armou?r', '\\w*armou?r(?:ed)?'],
    ['hats?|beanies?|baseball caps?|helmets?', 'hats?|beanies?|caps?|helmets?'],
    ['scarf|scarves', 'scarf|scarves'],
    ['gloves?|mittens?', 'gloves?|mittens?|gloved'],
    [
      'aprons?|overalls|dungarees|jumpsuits?|coveralls?',
      'aprons?|overalls|dungarees|jumpsuits?|coveralls?',
    ],
    ['denim(?! (?:jacket|shirt|vest|jeans|overalls))', 'denim|jeans'],
  ] as const
).map(([name, covers]) => [
  new RegExp(`(?<![\\w-])(?:${name})(?![\\w-])`, 'gi'),
  new RegExp(`(?<!\\w)(?:${covers})(?!\\w)`, 'i'),
]);

/** Colors by family, so "navy" fits a look that says blue. */
const COLORS: Record<string, string> = {
  ...{ red: 'red', crimson: 'red', scarlet: 'red', maroon: 'red', burgundy: 'red' },
  ...{ blue: 'blue', navy: 'blue', indigo: 'blue', teal: 'blue', turquoise: 'blue' },
  ...{ gray: 'gray', grey: 'gray', charcoal: 'gray', slate: 'gray', silver: 'gray' },
  ...{ white: 'white', cream: 'white', ivory: 'white', 'off-white': 'white' },
  ...{ brown: 'brown', tan: 'brown', beige: 'brown', khaki: 'brown' },
  ...{ green: 'green', olive: 'green', yellow: 'yellow', gold: 'yellow', golden: 'yellow' },
  ...{ black: 'black', orange: 'orange', purple: 'purple', violet: 'purple', pink: 'pink' },
};
const CLOTHS = new Set(
  'denim leather wool woolen canvas corduroy velvet silk satin suede fur fleece tweed linen plaid striped'.split(
    ' ',
  ),
);
/** Where the words that describe a garment begin. */
const STOPS = new Set(
  'a an the his her their its this that same and or of in into on over under with from to by at as is are wears wearing wear stays only no'.split(
    ' ',
  ),
);
/** "pants" is a garment only after a word like these: a tired runner pants too. */
const PANTS =
  /(?<=(?:his|her|their|the|in|wearing|wet|torn|dirty|dark|loose|baggy|cargo|track|black|gr[ae]y|blue|navy|brown|khaki|white|green|olive|denim|leather|work) )pants(?!\w)/gi;
const TROUSERS = GARMENTS.find(([n]) => n.source.includes('trousers'))![1];

/** People the picture of a subject says nothing about: "a teenager in a formal jacket". */
const OTHERS =
  /\b(teenagers?|teens?|kids?|child|children|boys?|girls?|m[ae]n|wom[ae]n|people|persons?|someone|somebody|others?|another|crowds?|spectators?|onlookers?|goons?|crew|gang|guards?|officers?|soldiers?|students?|figures?|strangers?|extras?|passers-?by|pedestrians?|workers?|candidates?|audience|famil(?:y|ies)|fighters?|hunters?|doctors?|nurses?|scientists?|reporters?)\b/gi;
/** "<Subject 1>, a young man with...": those words are the subject, not somebody else. */
const APPOSITION =
  /(<Subject\s+\d+>,?\s+(?:is\s+)?(?:an?|the)\s+(?:[\w-]+,?\s+){0,4}?)(teenager|teen|kid|child|boy|girl|man|woman|person|student|hunter)\b/gi;
/** "the jacket pockets of <Subject 1>", "the jacket and face of <Subject 1>". */
const OWNED =
  /^(?:\s+(?:pockets?|cuffs?|sleeves?|collar|hems?|front|back|hood|zip|zipper|fabric|and|the|face|hair|shoulders?|chest|arms?))*\s+of\s+(?:(?:the|[A-Z][\w'’-]*)\s+){0,3}(<Subject\s+(\d+)>)?/;
/** "the clothes come from this shot": the words then replace the picture. */
const REPLACED =
  /\b(?:clothes|clothing|outfit|wardrobe)\b[^.;,]{0,20}\b(?:come|comes|taken) from (?:this|the) shot\b/i;

export type Garment = {
  /** Whose it is, by <Subject N>; null for someone without a tag. */
  tag: number | null;
  /** The garment with the words that describe it: "faded slate-blue denim jacket". */
  words: string;
  covers: RegExp;
};

const describing = (before: string): string[] => {
  const out: string[] = [];
  for (const w of before.trim().split(/\s+/).reverse()) {
    const t = w.replace(/,$/, '');
    if (!/^[\w'’-]+$/.test(t) || /['’]s$/.test(t) || STOPS.has(t.toLowerCase()) || out.length > 5)
      break;
    out.unshift(t);
  }
  return out;
};

/** The garments a text names, each with its owner. `skip` are tags that wear nothing. */
export function garmentsIn(text: string, skip: ReadonlySet<number> = new Set()): Garment[] {
  const out: Garment[] = [];
  const plain = text.replace(/<d>[\s\S]*?<\/d>/g, ' ');
  for (const line of plain.split(/\n+/)) {
    // A retention line is about the reference it starts with.
    const lead = /^\s*<Subject\s+(\d+)>[^:]*:/i.exec(line);
    const about = lead && !skip.has(Number(lead[1])) ? Number(lead[1]) : null;
    for (const raw of line.split(/(?<=[.!?;])\s+/)) {
      const s = raw.replace(APPOSITION, (_, a: string, b: string) => a + ' '.repeat(b.length));
      const people = [
        ...[...s.matchAll(TAG_AT)]
          .map((m) => ({ at: m.index, tag: Number(m[1]) as number | null }))
          .filter((m) => !skip.has(m.tag!)),
        ...[...s.matchAll(OTHERS)].map((m) => ({ at: m.index, tag: null })),
      ].sort((a, b) => a.at - b.at);
      const found = [
        ...GARMENTS.flatMap(([name, covers]) => [...s.matchAll(name)].map((m) => ({ m, covers }))),
        ...[...s.matchAll(PANTS)].map((m) => ({ m, covers: TROUSERS })),
      ];
      for (const { m, covers } of found) {
        const end = m.index + m[0].length;
        const after = s.slice(end);
        const next = /^\s*<Subject\s+(\d+)>/i.exec(after);
        const owned = OWNED.exec(after);
        let tag = people.findLast((p) => p.at < m.index)?.tag;
        if (tag === undefined) tag = about;
        // "the jacket <Subject 3>" is a prop, or the picture of the garment itself.
        if (next) tag = skip.has(Number(next[1])) ? null : Number(next[1]);
        else if (owned?.[2]) tag = Number(owned[2]);
        else if (owned && people.find((p) => p.at > m.index)?.tag === null) tag = null;
        out.push({
          tag,
          words: [...describing(s.slice(0, m.index)), m[0]].join(' '),
          covers,
        });
      }
    }
  }
  return out;
}

const dressed = (look: string) => GARMENTS.some(([, covers]) => covers.test(look));

/** Whether a look's words cover a garment: the garment itself, its colors and its cloth. */
function covered(g: Garment, look: string): boolean {
  if (!g.covers.test(look)) return false;
  const has: string[] = look.toLowerCase().match(/[a-z]+/g) ?? [];
  const families = new Set(has.map((w) => COLORS[w]).filter(Boolean));
  return g.words
    .toLowerCase()
    .split(' ')
    .every((w) => {
      const parts = w.split('-');
      // "soot-black" and "red-lit" say what happened to it, not what it is.
      if (!parts.every((p) => p in COLORS || CLOTHS.has(p))) return true;
      return parts.every((p) => (p in COLORS ? families.has(COLORS[p]) : has.includes(p)));
    });
}

/**
 * The garments in a text that its owner's look doesn't have. `looks` holds each tag's words; a
 * look that names no garment settles nothing, so it is left alone. `also` is what other pictures
 * on the shot bring, like a costume.
 */
export function clothesOff(
  text: string,
  looks: ReadonlyMap<number, string>,
  { also = '', skip }: { also?: string; skip?: ReadonlySet<number> } = {},
): { tag: number; words: string[] }[] {
  const off = new Map<number, string[]>();
  const add = (tag: number, words: string) => {
    const had = off.get(tag) ?? [];
    if (!had.some((x) => x.toLowerCase() === words.toLowerCase())) off.set(tag, [...had, words]);
  };
  for (const g of garmentsIn(text, skip)) {
    const look = g.tag !== null && looks.get(g.tag);
    if (!look || !dressed(look) || covered(g, `${look} ${also}`)) continue;
    add(g.tag!, g.words);
  }
  for (const line of text.split(/\n+/)) {
    const m = REPLACED.exec(line);
    const tag = m && [...line.slice(0, m.index).matchAll(TAG_AT)].at(-1);
    if (tag && looks.has(Number(tag[1]))) add(Number(tag[1]), m[0]);
  }
  return [...off].map(([tag, words]) => ({ tag, words }));
}

const BODY =
  /\b(hands?|fists?|palms?|fingers?|wrists?|arms?|forearms?|sleeves?|cuffs?|shoulders?|chest|torso|back|legs?|feet|foot)\b/i;
const firstWords = (name: string) =>
  (name.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 2).map((w) => w.toLowerCase());

/** Whose body an asset shows a part of: "Kai's Scarred Hands" belongs to Kai Mercer. */
export function bodyOf<T extends { name: string; kind: string }>(
  asset: { name: string; kind: string },
  all: readonly T[],
): T | undefined {
  const m = /^(.+?)['’]s?\s+(.+)$/.exec(asset.name.trim());
  if (!m || !['character', 'prop'].includes(asset.kind) || !BODY.test(m[2]!)) return undefined;
  const who = firstWords(m[1]!);
  const cast = all.filter((a) => a.kind === 'character' && a.name !== asset.name);
  const named = (a: T) => firstWords(a.name);
  // "Kai" is Kai Mercer before he is Child Kai.
  return (
    cast.find((a) => named(a).join(' ') === who.join(' ')) ??
    cast.find((a) => named(a)[0] === who[0]) ??
    cast.find((a) => who.every((w) => named(a).includes(w)))
  );
}

/** Whether an asset's picture shows clothes that have to match from shot to shot. */
export const showsClothes = (
  a: { name: string; kind: string },
  all: readonly { name: string; kind: string }[],
) => a.kind === 'character' || !!bodyOf(a, all);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Puts a tag in place of each name, so cards and descriptions read like a prompt. A first name
 * that two of the cast share only counts for the one it starts.
 */
export function tagNames(text: string, cast: readonly { names: readonly string[] }[]): string {
  const names = cast.flatMap(({ names }, i) => {
    const first = names[0]?.trim().split(/\s+/)[0] ?? '';
    return [...names, ...(first.length > 2 ? [first] : [])].map((name) => ({ name, n: i + 1 }));
  });
  const longest = names.filter((x) => x.name).sort((a, b) => b.name.length - a.name.length);
  if (!longest.length) return text;
  const at = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${longest.map((x) => escape(x.name)).join('|')})(?![\\p{L}\\p{N}])`,
    'gu',
  );
  return text.replace(at, (m) => `<Subject ${longest.find((x) => x.name === m)!.n}>`);
}

/** The garments one picture's words name that another look doesn't have. */
export const garmentsMissing = (words: string, look: string): string[] =>
  dressed(look)
    ? [
        ...new Set(
          garmentsIn(words)
            .filter((g) => !covered(g, look))
            .map((g) => g.words),
        ),
      ]
    : [];
