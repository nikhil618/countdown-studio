/**
 * Who is heard in a shot. H3 makes up a voice for every scream, laugh or line it isn't given a
 * voice for, and a new one in every take, so whoever is heard needs their own voice on the shot.
 */

/** Sounds from someone's throat, as verbs and nouns. Breath alone has no timbre worth matching. */
const SOUND =
  /\b(?:scream|shriek|yell|shout|bellow|grunt|groan|gasp|moan|whimper|sob|laugh|chuckle|giggle|snicker|sigh|wail|howl|roar|growl|cough|snort|whisper|murmur|mutter|mumble)(?:s|ed)?\b|\b(?:screaming|shrieking|yelling|shouting|bellowing|grunting|groaning|gasping|moaning|whimpering|sobbing|laughing|chuckling|giggling|snickering|sighing|wailing|howling|roaring|growling|coughing|snorting|whispering|murmuring|muttering|mumbling|humming)\b|\b(?:hums|laughter|cr(?:y|ies|ied|ying) out|call(?:s|ed|ing)? out)\b/gi;

/** A line said aloud, thought or narrated, in a description that quotes it. */
const SAYS =
  /\b(?:says?|asks?|tells?|repl(?:y|ies)|answers?|adds?|calls?|thinks?|narrates?|mouths off)\b|(?<=>)\s*(?:\([^()]*\)\s*)?:/gi;
const QUOTE = /["\u201c][^"\u201d]+["\u201d]|(?<![\p{L}\p{N}])['\u2018][^\n]+?['\u2019](?!\p{L})/u;

const SUBJECT = /<Subject\s+(\d+)>/gi;

/** The sound is somebody else's, or a thing's: "the crowd screams", "the iron groans". */
const OTHERS =
  /\b(?:crowd|people|guests?|others?|audience|bystanders?|strangers?|someone|somebody|everyone|everybody|voices?|off-?screen|one of them|friends?|kids?|boys?|girls?|m[ae]n|wom[ae]n|dogs?|cats?|creatures?|monsters?|beasts?|hounds?|pack|teeth|jaws|claws|iron|metal|steel|wood|bricks?|stones?|concrete|pipes?|blades?|doors?|gates?|hinges?|floors?|walls?|ceiling|tunnel|engines?|tyres|tires|brakes|sirens?|alarms?|wind|storm|rift|lamps?|machines?|trains?|trucks?|cars?|phones?|radio|tv|television|screens?)\b/i;
const NOT_HEARD =
  /\b(?:no|not|never|without|silent|silently|soundless|soundlessly|swallows?|holds? back|bites? back|before|instead of)\s+(?:\w+\s+){0,2}$/i;
/** Words that can follow "laughing"; before anything else it describes a thing: "a humming lamp". */
const AFTER_ING =
  /^\s*(?:$|[.,;:!?<(]|(?:in|at|with|as|and|through|to|into|over|under|on|from|while|until|for|so|out|back|up|down|softly|quietly|loudly|hard|weakly|again|too)\b)/i;
const PRONOUN = /\b(?:he|she|his|her|him)\b/i;

export type Heard = {
  /** Someone who can have a voice, so not a prop or a place. */
  person: boolean;
  /** They have a voice of their own in the library. */
  voiced: boolean;
  /** Their picture is on the shot. "He" is only read as someone who is seen. */
  seen: boolean;
};

const parts = (text: string) =>
  text.split(/\n+|(?<=[.!?]["'\u2019\u201d]?)\s+(?=[A-Z<[(])/).filter((s) => s.trim());

/**
 * The people a text makes heard, by their place in `cast`, with the words that say so. <Subject 1>
 * is the first of the cast. Sounds that could be someone else's are left out.
 */
export function heardIn(text: string, cast: readonly Heard[]): Map<number, string> {
  const out = new Map<number, string>();
  const add = (i: number | undefined, words: string) => {
    if (i !== undefined && cast[i]?.voiced && !out.has(i)) out.set(i, words.trim());
  };
  // H3's layout says who speaks a line: "<Subject 2> (S1) says", "the inner voice of <Subject 2> (S1)".
  for (const m of text.matchAll(/<Subject\s+(\d+)>\s*\(S\d+\)/gi)) add(Number(m[1]) - 1, 'a line');

  const alone = cast.flatMap((c, i) => (c.person && c.voiced && c.seen ? [i] : []));
  for (const s of parts(text.replace(/<d>[\s\S]*?<\/d>/gi, '<d></d>'))) {
    const people = [...s.matchAll(SUBJECT)]
      .map((m) => ({ i: Number(m[1]) - 1, at: m.index, end: m.index + m[0].length }))
      .filter((t) => cast[t.i]?.person);
    const quote = QUOTE.exec(s);
    // What a line says is not what is heard: "Stop laughing!"
    const body = quote
      ? s.slice(0, quote.index) +
        ' '.repeat(quote[0].length) +
        s.slice(quote.index + quote[0].length)
      : s;
    const sounds = [...body.matchAll(SOUND)].filter((m) => {
      const after = body.slice(m.index + m[0].length);
      if (/^\s+(?:lines?|tracks?)\b/i.test(after)) return false;
      if (/ing$/i.test(m[0]) && !AFTER_ING.test(after)) return false;
      // "He listens to her humming", "a snort echoes from the dark": someone else's.
      if (/ing$/i.test(m[0]) && /\b(?:his|her|their|the)\s+$/i.test(body.slice(0, m.index)))
        return false;
      if (/^\s+(?:echo(?:es)?|comes?|rings?|sounds?|carries)\b(?!\s+from\s+<)/i.test(after))
        return false;
      const of = /^\s+(?:of|from)\s+((?:\w+\s+){0,2}\w+)/i.exec(after);
      return !(of && OTHERS.test(of[1]!)) && !NOT_HEARD.test(body.slice(0, m.index));
    });
    for (const m of [...sounds, ...(quote ? body.matchAll(SAYS) : [])]) {
      const end = m.index + m[0].length;
      // "The scream of <Subject 2>", "a laugh breaks out of <Subject 2>".
      const owner = /^[^.<]{0,30}\b(?:of|from|shakes)\s+(?=<Subject)/i.exec(body.slice(end));
      const next = owner && people.find((p) => p.at === end + owner[0].length);
      if (next) {
        add(next.i, m[0]);
        continue;
      }
      const before = people.filter((p) => p.end <= m.index);
      const last = before.at(-1);
      if (!last) {
        const lead = body.slice(0, m.index);
        if (alone.length === 1 && PRONOUN.test(body) && !people.length && !OTHERS.test(lead))
          add(alone[0], m[0]);
        continue;
      }
      // "<Subject 2> kicks <Subject 3> away and screams": the one who kicks screams.
      const first = before[0]!;
      const since = body.slice(first.end, m.index);
      if (
        /(?:\band|,)\s+(?:\w+ly\s+)?$/i.test(since) &&
        /s(?: out)?$/i.test(m[0]) &&
        !/\b(?:as|while|until|when|which|who|that|makes?|lets?)\b/i.test(since)
      ) {
        add(first.i, m[0]);
        continue;
      }
      // "<Subject 2> bent over the lamp, humming".
      const trailing =
        /ing(?: out)?$/i.test(m[0]) && /,\s+(?:\w+\s+)?$/.test(body.slice(0, m.index));
      if (trailing || !OTHERS.test(body.slice(last.end, m.index))) add(last.i, m[0]);
    }
  }
  return out;
}
