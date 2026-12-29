import { describe, expect, it } from 'vitest';
import {
  checkPrompt,
  forRewrite,
  REWRITE_CODES,
  isLegacyPrompt,
  joinPromptSections,
  sectionsFor,
  paragraphSections,
  promptLayout,
  retentionFor,
  SHEET_NOTE,
  studioSections,
  repairPrompt,
  voiceWarning,
  withLibraryIdentity,
  type GuideShot,
} from './promptguide.js';

const HERO =
  'a lean young man with short spiky black hair, amber eyes, a thin scar through the left eyebrow, wearing a charcoal high-collar jacket with red piping';
const SWORD = 'a straight single-edged sword with a black wrapped grip and a red tassel';

const shot: GuideShot = {
  duration_s: 8,
  frame_shape: '16:9',
  pictures: [
    { name: 'Hero', kind: 'character', exact_words: HERO },
    { name: 'Sword', kind: 'prop', exact_words: SWORD },
  ],
  voices: [],
};

/** The guide's own single-character root shot, in the studio's sections. */
const good = () => ({
  ...paragraphSections(shot),
  action:
    "<Subject 1> lies face down on cracked stone, then pushes up onto one knee. <Subject 1> turns his head toward the sword <Subject 2> lying an arm's length away. <Subject 1> reaches out and closes his right hand around the grip of the sword <Subject 2>. <Subject 1> rises to his feet holding the sword <Subject 2> low at his side.",
  camera: 'Low-angle medium shot, slow dolly in, focus stays on the face of <Subject 1>.',
  look: '2D donghua animation, dusk light through smoke, warm rim light, muted palette with red accents.',
  sound: 'Distant sirens, falling debris, a sharp metallic scrape as the sword lifts.',
  negative:
    'The face, hair and jacket of <Subject 1> match the reference throughout. Only <Subject 1> and the sword <Subject 2> are in frame.',
});

const codes = (c: ReturnType<typeof checkPrompt>) => ({
  problems: c.problems.map((p) => p.code),
  warnings: c.warnings.map((p) => p.code),
});

describe('prompt guide', () => {
  it('writes the reference map and identity from the refs', () => {
    const s = paragraphSections({ ...shot, voices: [{ name: 'Hero voice' }] });
    expect(s.refmap).toBe(
      'Create a 8-second 16:9 video. <Subject 1> is the character Hero. <Subject 2> is the prop Sword. <Audio 1> is the voice Hero voice. Use the references only for how each one looks, not for pose, framing or background.',
    );
    expect(s.identity).toBe(`<Subject 1> is ${HERO}. <Subject 2> is ${SWORD}.`);
  });

  it("passes the guide's own example", () => {
    expect(codes(checkPrompt(good(), shot))).toEqual({ problems: [], warnings: [] });
  });

  it('joins guide prompts as plain paragraphs and older ones with headers', () => {
    const text = joinPromptSections(good());
    expect(text.startsWith('Create a 8-second')).toBe(true);
    expect(text).not.toContain('[');
    const old = { output: '6 seconds', timeline: '0.0s–6.0s Kai runs' };
    expect(isLegacyPrompt(old)).toBe(true);
    expect(sectionsFor(old)[0]!.key).toBe('output');
    expect(joinPromptSections(old)).toBe(
      '[OUTPUT SPECIFICATION]\n6 seconds\n\n[TIMELINE AND REFERENCE MAPPING]\n0.0s–6.0s Kai runs',
    );
  });

  it('rebuilds identity from the library as it is now', () => {
    const p = { ...good(), identity: '<Subject 1> is an old description.' };
    const fresh = withLibraryIdentity(p, shot.pictures)!;
    expect(fresh.identity).toBe(`<Subject 1> is ${HERO}. <Subject 2> is ${SWORD}.`);
    expect(codes(checkPrompt(fresh, shot)).problems).toEqual([]);
    // Older-layout prompts and empty ones are left alone.
    const old = { output: '6 seconds', characters: 'Hero.' };
    expect(withLibraryIdentity(old, shot.pictures)).toBe(old);
    expect(withLibraryIdentity(null, shot.pictures)).toBeNull();
  });

  describe('repairs', () => {
    const pic = (name: string, kind: string) => ({ name, kind, exact_words: `${name} words` });
    const kai = pic('Kai', 'character');
    const bag = pic('Bag', 'prop');
    const tunnel = pic('Sewer Tunnel', 'scene');
    const grate = pic('Grate From Below', 'scene');
    const at = (pictures: GuideShot['pictures'], more: Partial<GuideShot> = {}): GuideShot => ({
      duration_s: 6,
      frame_shape: '16:9',
      pictures,
      voices: [],
      ...more,
    });
    const written = (action: string, was = at([kai, tunnel, bag])) => ({
      ...paragraphSections(was),
      action,
    });

    it('leaves a prompt that fits alone', () => {
      const p = written('<Subject 1> runs.');
      expect(repairPrompt(p, at([kai, tunnel, bag]))).toEqual({ sections: p, repairs: [] });
    });

    it('moves tags with their asset when one place is taken off and another added', () => {
      const shot = at([kai, bag, grate]);
      const r = repairPrompt(written('<Subject 1> drops <Subject 3>.'), shot);
      expect(r.sections!.action).toBe('<Subject 1> drops <Subject 2>.');
      expect(r.sections!.refmap).toBe(paragraphSections(shot).refmap);
      expect(r.sections!.identity).toContain('<Subject 3> is Grate From Below words.');
      expect(checkPrompt(r.sections, shot).problems).toEqual([]);
      // Saving the repaired prompt and reading it again changes nothing.
      expect(repairPrompt(r.sections, shot).repairs).toEqual([]);
    });

    it('never points a tag at another asset when its own is gone', () => {
      const shot = at([kai, bag, grate]);
      const r = repairPrompt(written('<Subject 1> looks down <Subject 2>.'), shot);
      expect(r.sections!.action).toBe('<Subject 1> looks down <Removed: Sewer Tunnel>.');
      const c = checkPrompt(r.sections, shot);
      expect(c.problems.map((p) => p.code)).toEqual(['REMOVED_REF']);
      expect(c.problems[0]!.message).toBe(
        'The prompt still describes Sewer Tunnel, which was taken off the shot. Write the prompt again without it.',
      );
    });

    it('updates the length and a renamed asset, keeping its tags', () => {
      const shot = at([{ ...kai, name: 'Kai Mercer' }, tunnel, bag], { duration_s: 8 });
      const r = repairPrompt(written('<Subject 1> runs.'), shot);
      expect(r.sections!.refmap).toMatch(
        /^Create a 8-second 16:9 video\. <Subject 1> is the character Kai Mercer\./,
      );
      expect(r.sections!.action).toBe('<Subject 1> runs.');
      expect(r.repairs).toEqual(['OPENING_LINE']);
    });

    it('renumbers voices', () => {
      const was = at([kai], { voices: [{ name: 'Kai voice' }, { name: 'Mom voice' }] });
      const shot = at([kai], { voices: [{ name: 'Mom voice' }, { name: 'Kai voice' }] });
      const r = repairPrompt(written('<Audio 1> says hi to <Audio 2>.', was), shot);
      expect(r.sections!.action).toBe('<Audio 2> says hi to <Audio 1>.');
    });

    it('leaves a reference map written by hand and older layouts alone', () => {
      const mine = { ...written('<Subject 3> falls.'), refmap: 'My own words.' };
      const r = repairPrompt(mine, at([kai, bag]));
      expect(r.sections).toMatchObject({ refmap: 'My own words.', action: '<Subject 3> falls.' });
      const old = { output: '6 seconds', characters: 'Kai.' };
      expect(repairPrompt(old, at([kai])).sections).toBe(old);
    });
  });

  it('blocks retyped looks and labels that do not match the refs', () => {
    const p = good();
    p.identity = p.identity.replace('short spiky black hair', 'dark tousled hair');
    p.action = p.action.replace('<Subject 2> lying', '<Subject 3> lying');
    const c = checkPrompt(p, shot);
    expect(codes(c).problems).toEqual(['IDENTITY_MISMATCH', 'UNKNOWN_SUBJECT']);
    expect(c.problems[0]!.message).toContain('Hero');
  });

  it('blocks tags that describe a different picture slot than the job sends', () => {
    // Slots: 1 Hero, 2 Sword. A prompt written when the refs were the other way round.
    const swapped: GuideShot = { ...shot, pictures: [shot.pictures[1]!, shot.pictures[0]!] };
    const p = { ...paragraphSections(swapped), action: good().action };
    const c = checkPrompt(p, shot);
    expect(codes(c).problems).toEqual(['REF_ORDER_MISMATCH', 'REF_ORDER_MISMATCH']);
    expect(c.problems[0]!.message).toBe(
      'The prompt says <Subject 1> is Sword, but picture slot 1 sends Hero. Write the prompt again so each tag matches its slot.',
    );
    // Identity written by hand in the wrong order is caught by its exact words too.
    const q = good();
    q.identity = `<Subject 1> is ${SWORD}. <Subject 2> is ${HERO}.`;
    expect(codes(checkPrompt(q, shot)).problems).toEqual([
      'REF_ORDER_MISMATCH',
      'REF_ORDER_MISMATCH',
    ]);
  });

  it('blocks a tag for a picture the workflow has no slot for', () => {
    const oneSlot: GuideShot = { ...shot, pictures: [shot.pictures[0]!] };
    expect(codes(checkPrompt(good(), oneSlot)).problems).toEqual(['UNKNOWN_SUBJECT']);
  });

  it('blocks a reference that is never tagged', () => {
    const c = checkPrompt({ action: `The ${HERO} runs. ${SWORD}.`, camera: 'Wide.' }, shot);
    expect(codes(c).problems).toEqual(['UNTAGGED_REF']);
    expect(c.problems[0]!.message).toContain('Hero (<Subject 1>), Sword (<Subject 2>)');
  });

  it('warns about colons, dashes, pronouns, mixed details and scenery in the action', () => {
    const p = good();
    p.action = [
      '<Subject 1> stands — then turns.',
      'Camera: low angle on <Subject 1>.',
      'He grabs the sword <Subject 2>.',
      '<Subject 1> in a charcoal jacket swings the sword <Subject 2>.',
      'The sky over the plaza burns.',
    ].join(' ');
    expect(codes(checkPrompt(p, shot)).warnings).toEqual([
      'ACTION_COLON',
      'ACTION_DASH',
      'UNTAGGED_PRONOUN',
      'MIXED_DETAILS',
      'SCENERY_IN_ACTION',
    ]);
  });

  it('allows dashes and colons inside time ranges and checks they cover the shot', () => {
    const p = good();
    p.action =
      'From 0 to 2 seconds <Subject 1> grips the sword <Subject 2>. From 2 to 4 seconds <Subject 1> raises the sword <Subject 2>. From 4 to 8 seconds <Subject 1> holds still.';
    expect(codes(checkPrompt(p, shot)).warnings).toEqual([]);
    p.action =
      '0-2 s <Subject 1> grips the sword <Subject 2>. 3-6 s <Subject 1> raises the sword <Subject 2>.';
    expect(codes(checkPrompt(p, shot)).warnings).toEqual(['TIMELINE_GAPS']);
  });

  it('warns about short time ranges, ban lists and a place that never appears', () => {
    // Take 2 of "Rain Through the Grate": 1-second ranges rendered as five cuts.
    const place: GuideShot = {
      ...shot,
      duration_s: 6,
      pictures: [...shot.pictures, { name: 'Sewer Tunnel', kind: 'scene', exact_words: '' }],
    };
    const p = {
      ...paragraphSections(place),
      action:
        'From 0 to 1 seconds <Subject 1> steps onto the grate. From 1 to 3 seconds <Subject 1> lifts the sword <Subject 2>. From 3 to 6 seconds <Subject 1> holds still.',
      camera: 'Low angle.',
      negative: 'No subtitles, no watermark, no logos, no extra characters.',
    };
    const c = checkPrompt(p, place);
    expect(codes(c).warnings).toEqual([
      'NO_EXACT_WORDS',
      'SHORT_BEATS',
      'BAN_LIST',
      'PLACE_NOT_SHOWN',
    ]);
    expect(c.warnings.find((w) => w.code === 'SHORT_BEATS')!.excerpt).toBe('0 to 1 seconds');
    expect(c.warnings.find((w) => w.code === 'BAN_LIST')!.message).toMatch(
      /^4 "no \.\.\." phrases/,
    );
    // Named in the look, the place is fine.
    p.camera = 'Low angle inside <Subject 3>.';
    expect(codes(checkPrompt(p, place)).warnings).not.toContain('PLACE_NOT_SHOWN');
  });

  it('warns about long clips, long single-character shots and cuts with two characters', () => {
    const p = good();
    expect(codes(checkPrompt(p, { ...shot, duration_s: 13 })).warnings).toEqual([
      'LONG_SINGLE',
      'LONG_CLIP',
    ]);
    const two: GuideShot = {
      ...shot,
      pictures: [...shot.pictures, { name: 'Rival', kind: 'character', exact_words: 'a rival' }],
    };
    const q = {
      ...paragraphSections(two),
      action: `${p.action} Cut to <Subject 3> watching.`,
    };
    expect(codes(checkPrompt(q, two)).warnings).toEqual(['MULTI_CUT']);
  });

  it('flags the older layout the way the first renders were written', () => {
    const old = {
      output: 'duration: 6 seconds; reference images used in exact input order: 1 Hero, 2 Sword',
      characters: `Hero (${HERO}). On screen: upper body.`,
      props: `Sword (${SWORD}). Held by Hero.`,
      timeline:
        '0.0s–2.0s: Hero holds the sword. Rain streaks visible.\n2.0s–6.0s: The claw yanks it down.\nStrict order of actions:\n1. Hero grips the sword.',
      negative: 'no subtitles',
    };
    const c = codes(checkPrompt(old, { ...shot, duration_s: 6 }));
    expect(c.problems).toEqual(['UNTAGGED_REF']);
    expect(c.warnings).toEqual([
      'ACTION_COLON',
      'UNTAGGED_PRONOUN',
      'SCENERY_IN_ACTION',
      'ACTION_TWICE',
    ]);
  });

  it('warns when an asset has no exact words', () => {
    const s: GuideShot = {
      ...shot,
      pictures: [{ name: 'Tunnel', kind: 'scene', exact_words: '' }],
    };
    const c = checkPrompt({ ...paragraphSections(s), action: '<Subject 1> drips.' }, s);
    expect(codes(c)).toEqual({ problems: [], warnings: ['NO_EXACT_WORDS'] });
  });

  it('checks nothing when no prompt is written', () => {
    expect(codes(checkPrompt(null, shot))).toEqual({ problems: [], warnings: [] });
  });
});

/** The Hero shot in H3's official reference layout. */
const DESCRIPTION = [
  'The target video is a live-action cinematic film shot at dusk, with smoke in the air, warm rim light and a muted palette with red accents.',
  "[Shot 1] A low-angle medium shot frames a ruined city plaza of cracked gray stone, with drifting smoke and broken pillars fading into haze behind. <Subject 1> lies face down in the center of the frame, his charcoal high-collar jacket with red piping streaked with dust. The sword <Subject 2> lies on the stone an arm's length to the right, its black wrapped grip and red tassel catching the low orange light.",
  '<Subject 1> presses both palms against the stone and pushes up onto one knee, breathing hard. <Subject 1> turns his head toward the sword <Subject 2> as smoke drifts between them. The amber eyes of <Subject 1> narrow. <Subject 1> reaches out with his right hand and closes his fingers around the grip of the sword <Subject 2>. The red tassel of the sword <Subject 2> swings once as it leaves the ground.',
  '<Subject 1> rises to his feet in one steady motion and holds the sword <Subject 2> low at his side, the blade angled toward the stone. Dust slides off the shoulders of <Subject 1> as he settles into a still, guarded stance. The final frame holds on <Subject 1> standing in the smoke with the sword <Subject 2> lowered and the plaza quiet behind him.',
  'The camera pushes in with small amplitude at slow speed from the start of the shot to the end, keeping the face of <Subject 1> in focus and the sword <Subject 2> in the lower part of the frame. The warm rim light outlines <Subject 1> against the haze, and small embers drift through the smoke above the plaza.',
  'Distant sirens wail beyond the plaza while loose debris falls and clatters on the stone. A sharp metallic scrape rings out as <Subject 1> lifts the sword <Subject 2> from the ground. The jacket of <Subject 1> rustles softly as he stands. The breathing of <Subject 1> slows and steadies as the shot holds on his guarded stance at the end.',
  'The camera keeps the same low angle throughout, and the plaza, the smoke and the warm light stay consistent from the first frame to the last. The face, scar and spiky black hair of <Subject 1> stay clearly visible in the light for the whole take. The sword <Subject 2> keeps its straight single edge, black grip and red tassel unchanged.',
].join(' ');

const r2v = (over: Record<string, string> = {}) => ({
  ...studioSections(shot),
  summary:
    '[reference generation] <Subject 1> wakes on a ruined plaza after an explosion and takes up the sword <Subject 2>.',
  retention: retentionFor(shot),
  description: DESCRIPTION,
  soundscape: 'Distant sirens, falling debris and drifting smoke over a quiet ruined plaza.',
  music: 'N/A',
  ...over,
});

it('asks which side of the frame each of two people is on', () => {
  const two: GuideShot = {
    ...shot,
    pictures: [{ name: 'Rival', kind: 'character', exact_words: 'a rival' }, ...shot.pictures],
  };
  const sides = (words: string, s = two) =>
    checkPrompt(r2v({ description: `[Shot 1] ${words}` }), s).warnings.some(
      (w) => w.code === 'SIDES_MISSING',
    );
  expect(sides('<Subject 1> faces <Subject 2>. The camera pans left at slow speed.')).toBe(true);
  expect(sides('<Subject 1> lifts the bag in the right hand of <Subject 2>.')).toBe(true);
  expect(sides('<Subject 1> looks to the left hand of <Subject 2>.')).toBe(true);
  expect(sides('<Subject 1> stands on the left half of the frame facing right.')).toBe(false);
  expect(sides('<Subject 1> waits at frame left.')).toBe(false);
  expect(sides('<Subject 1> stands still.', shot)).toBe(false);
});

describe('a shot joined to another', () => {
  const held = (action: string, over = {}) =>
    checkPrompt({ ...good(), action }, { ...shot, held: { start_s: 22 / 24, end_s: 0 }, ...over })
      .warnings.map((w) => w.code)
      .filter((c) => c === 'HELD_TIME' || c === 'LONG_LINES');
  const line = (n: number) => `<Subject 1> says <d>[English] ${Array(n).fill('go').join(' ')}</d>.`;

  it('warns about new action in the part already filmed, and lines too long for the rest', () => {
    expect(held('At 0.5 seconds <Subject 1> turns.')).toEqual(['HELD_TIME']);
    expect(held('At 2 seconds <Subject 1> turns.')).toEqual([]);
    expect(held(line(24))).toEqual([]);
    expect(held(line(25))).toEqual(['LONG_LINES']);
    const free = { held: { start_s: 0, end_s: 0 } };
    expect(held(`At 0.5 seconds ${line(25)}`, free)).toEqual([]);
  });
});

describe("H3's official reference layout", () => {
  it('defines each subject with its exact words, one line each', () => {
    const s = studioSections({ ...shot, voices: [{ name: 'Hero voice' }] });
    expect(s.subjects).toBe(
      [
        `<Subject 1> is the character Hero: ${HERO}.`,
        `<Subject 2> is the prop Sword: ${SWORD}.`,
        '<Audio 1> is the voice Hero voice, a voice-timbre reference.',
      ].join('\n'),
    );
  });

  it('says a full sheet shows one character, in new and saved prompts', () => {
    const [hero, sword] = shot.pictures;
    const sheet: GuideShot = { ...shot, pictures: [{ ...hero!, sheet: true }, sword!] };
    const s = studioSections(sheet).subjects;
    expect(s).toContain(`<Subject 1> is the character Hero: ${HERO}. ${SHEET_NOTE}`);
    expect(s.split('\n')[1]).toBe(`<Subject 2> is the prop Sword: ${SWORD}.`);
    expect(retentionFor(sheet)).toContain('one Hero is in the shot');
    // A prompt saved before the sheet gets the new line, and keeps its own words.
    const r = repairPrompt(r2v(), sheet);
    expect(r.repairs).toEqual(['EXACT_WORDS']);
    expect(r.sections).toEqual({ ...r2v(), subjects: s });
    expect(codes(checkPrompt(r.sections, sheet))).toEqual({ problems: [], warnings: [] });
    expect(repairPrompt(r.sections, sheet).repairs).toEqual([]);
    // Without exact words the name still reads back.
    const bare: GuideShot = { ...shot, pictures: [{ ...hero!, exact_words: '', sheet: true }] };
    const back = repairPrompt(r2v({ subjects: studioSections(bare).subjects }), {
      ...bare,
      pictures: [sword!, ...bare.pictures],
    });
    expect(back.repairs).toContain('TAGS_RENUMBERED');
  });

  it('passes a prompt written to the guide', () => {
    expect(codes(checkPrompt(r2v(), shot))).toEqual({ problems: [], warnings: [] });
  });

  it('joins the fields with their labels, in order', () => {
    const text = joinPromptSections(r2v());
    expect(text.startsWith('subject_definitions:\n<Subject 1> is the character Hero')).toBe(true);
    const at = [
      'subject_definitions:',
      'summary:',
      'retention_analysis:',
      'detailed_description:',
      'overall_soundscape:',
      'non_diegetic_music:\nN/A',
    ].map((l) => text.indexOf(l));
    expect(at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1]!))).toBe(true);
    expect(promptLayout(r2v())).toBe('r2v');
    expect(promptLayout(good())).toBe('paragraphs');
    expect(sectionsFor(r2v())[3]!.header).toBe('detailed_description');
  });

  it('flags missing music, markers, shot layout and camera words', () => {
    const c = checkPrompt(
      r2v({
        music: '',
        retention: '<Subject 1> (appears in [Shot 1]): fully_preserved - kept.',
        summary: 'Hero takes the sword <Subject 2>.',
        description: DESCRIPTION.replace(
          'The camera pushes in with small amplitude at slow speed',
          'The view drifts',
        )
          .replace('[Shot 1] ', '')
          .concat(' [Shot 2] At 00:06.000, the camera cuts to the face of <Subject 1>.'),
      }),
      shot,
    );
    expect(codes(c).warnings).toEqual(
      expect.arrayContaining([
        'SHOT_LAYOUT',
        'MULTI_SHOT',
        'CAMERA_MOVE',
        'RETENTION_MISSING',
        'NO_MUSIC_FIELD',
        'SUMMARY_TYPE',
      ]),
    );
    expect(c.warnings.find((w) => w.code === 'RETENTION_MISSING')!.message).toContain(
      '<Subject 2>',
    );
  });

  it('warns when the description is far off the guide length', () => {
    const c = checkPrompt(
      r2v({
        description:
          'A style line. [Shot 1] <Subject 1> lifts the sword <Subject 2>. The camera holds a static shot.',
      }),
      shot,
    );
    expect(codes(c).warnings).toEqual(['DESCRIPTION_LENGTH']);
  });

  it('lets dialogue keep its own punctuation', () => {
    const c = checkPrompt(
      r2v({
        description: DESCRIPTION.replace(
          'breathing hard.',
          'breathing hard. <Subject 1> (S1) says: <d>[English] Not yet - not like this.</d>',
        ),
      }),
      shot,
    );
    // Only the missing voice, nothing about the dash or colon.
    expect(codes(c)).toEqual({ problems: [], warnings: ['NO_VOICE'] });
  });

  it('still blocks swapped definitions and retyped looks', () => {
    const swapped = { ...shot, pictures: [shot.pictures[1]!, shot.pictures[0]!] };
    expect(codes(checkPrompt(r2v(), swapped)).problems).toContain('REF_ORDER_MISMATCH');
    const retyped = r2v({
      subjects: studioSections(shot).subjects.replace('amber eyes', 'brown eyes'),
    });
    expect(codes(checkPrompt(retyped, shot)).problems).toContain('IDENTITY_MISMATCH');
  });

  describe('repair', () => {
    it('fills in exact words saved later', () => {
      const before = {
        ...shot,
        pictures: [shot.pictures[0]!, { ...shot.pictures[1]!, exact_words: '' }],
      };
      const r = repairPrompt(r2v({ subjects: studioSections(before).subjects }), shot);
      expect(r.repairs).toEqual(['EXACT_WORDS']);
      expect(r.sections!.subjects).toBe(studioSections(shot).subjects);
      expect(repairPrompt(r.sections, shot).repairs).toEqual([]);
    });

    it('moves tags when the refs are reordered', () => {
      const now = { ...shot, pictures: [shot.pictures[1]!, shot.pictures[0]!] };
      const r = repairPrompt(r2v(), now);
      expect(r.repairs).toEqual(['TAGS_RENUMBERED', 'OPENING_LINE']);
      expect(r.sections!.summary).toContain('<Subject 2> wakes');
      expect(r.sections!.retention!.startsWith('<Subject 2> (appears')).toBe(true);
      expect(codes(checkPrompt(r.sections, now)).problems).toEqual([]);
    });

    it('names a reference taken off the shot instead of a tag past the end', () => {
      const grate = {
        name: 'Grate From Below',
        kind: 'scene',
        exact_words: 'a wet iron grate seen from below',
      };
      const before = { ...shot, pictures: [grate, ...shot.pictures] };
      const p = r2v({
        subjects: studioSections(before).subjects,
        summary:
          '[reference generation] <Subject 2> lifts the sword <Subject 3> under the grate <Subject 1>.',
        retention: retentionFor(before),
      });
      const r = repairPrompt(p, shot);
      expect(r.sections!.summary).toBe(
        '[reference generation] <Subject 1> lifts the sword <Subject 2> under the grate <Removed: Grate From Below>.',
      );
      expect(r.sections!.subjects).toBe(studioSections(shot).subjects);
      const c = checkPrompt(r.sections, shot);
      expect(c.problems.map((x) => x.code)).toEqual(['REMOVED_REF']);
      expect(c.problems[0]!.message).toContain('Grate From Below');
    });

    it('leaves hand-written definitions alone', () => {
      const mine = r2v({ subjects: 'Subject one is our hero.' });
      expect(repairPrompt(mine, shot).sections).toBe(mine);
    });
  });
});

describe('voices', () => {
  const none = { voices: [] };
  const code = (v: { name: string }[], text: string) => voiceWarning({ voices: v }, text)?.code;

  it('warns when a spoken line has no voice', () => {
    for (const t of [
      '<Subject 1> (S1) says, <d>[English] We go now.</d>',
      "He shouts down. Dialogue: 'Hey! That's my gran's!'",
      "Voice, calm: 'Core online.'",
      'Kai lowers the pipe. “Nope.”',
    ])
      expect(code(none.voices, t), t).toBe('NO_VOICE');
    for (const t of [
      "Rain falls through the grate onto Kai's sneakers. It doesn't stop.",
      "It hits Kai's chest; its jaws clamp the pipe, his feet slide from under him.",
      "A neon sign reads 'OPEN' over June's door.",
    ])
      expect(code(none.voices, t), t).toBeUndefined();
  });

  it('wants a voice for each speaker', () => {
    const two = '<Subject 1> (S1) says, <d>Gran.</d> <Subject 2> (S2) says, <d>Kai.</d> (S1) nods.';
    expect(code([{ name: 'Kai' }], two)).toBe('FEW_VOICES');
    expect(code([{ name: 'Kai' }, { name: 'June' }], two)).toBeUndefined();
  });
});

describe('clips with cuts inside', () => {
  const clip = (style: 'cuts' | 'action', times: string[], duration_s = 5) => {
    const views = times.map((t, i) => ` [Shot ${i + 2}] At ${t}, the camera cuts to a close-up.`);
    return checkPrompt(
      {
        summary: '[reference generation] Cuts.',
        music: 'N/A',
        description: `A film. [Shot 1] The camera pushes in.${views.join('')}`,
      },
      { duration_s, frame_shape: '16:9', pictures: [], voices: [], style },
    ).warnings.filter((w) => /^(CUT|MULTI)/.test(w.code));
  };
  it('take the fight that worked', () => {
    const fight = ['00:01.300', '00:02.500', '00:03.600', '00:04.700', '00:05.800'];
    expect(clip('action', fight, 8)).toEqual([]);
    expect(clip('cuts', ['00:03.000', '00:06.000'], 9)).toEqual([]);
  });
  it('say when cuts are missing, out of order, too slow or too fast', () => {
    expect(clip('action', [])[0]!.code).toBe('CUTS_MISSING');
    expect(clip('action', ['00:02.500', '00:01.200'])[0]!.code).toBe('CUT_TIMES');
    expect(clip('action', ['00:06.000'])[0]!.code).toBe('CUT_TIMES');
    expect(clip('action', ['00:04.000'])[0]!.message).toContain('[Shot 1] lasts 4 seconds');
    expect(clip('cuts', ['00:00.500'])[0]!.code).toBe('CUT_PACE');
    // Too short gets one rewrite. Too long is only pointed out.
    expect(clip('cuts', ['00:02.000'], 9)[0]!.code).toBe('CUT_LONG');
    expect(REWRITE_CODES.has('CUT_PACE')).toBe(true);
    expect(REWRITE_CODES.has('CUT_LONG')).toBe(false);
  });
});

describe('what sends a prompt back to the writer', () => {
  const shot: GuideShot = {
    duration_s: 8,
    frame_shape: '16:9',
    pictures: [
      { name: 'Kai', kind: 'character', exact_words: 'a boy' },
      { name: 'Hands', kind: 'prop', exact_words: 'two hands' },
      { name: 'Stage', kind: 'scene', exact_words: 'a round stage' },
    ],
    voices: [{ name: 'VOICE_kai', of: 'Kai' }],
    style: 'cuts',
  };
  const found = (sentence: string) =>
    checkPrompt({ description: sentence }, shot)
      .warnings.map((w) => w.code)
      .filter((c) => c === 'UNTAGGED_PRONOUN' || c === 'MIXED_DETAILS');

  it.each([
    'It is cut with hard cuts.',
    'It plays as one unbroken camera move at raw real-time speed.',
    'Only this eye and the skin around it are in frame.',
    'The fingers splay as the weight of the crawl lands on them.',
    'The white light flutters and the low hum cuts off with it.',
    'Every view takes place on the white stage of <Subject 3>, with <Subject 1> on the left half.',
    'The dark eyes of <Subject 1> track the slow turn of <Subject 2>.',
  ])('not: %s', (s) => expect(found(s)).toEqual([]));

  it.each([
    ['Around him the crowd howls.', 'UNTAGGED_PRONOUN'],
    ['She turns to <Subject 1>.', 'UNTAGGED_PRONOUN'],
    ['It lunges at <Subject 1>.', 'UNTAGGED_PRONOUN'],
    ['<Subject 1> lifts <Subject 2> to the soot-black sleeve.', 'MIXED_DETAILS'],
  ])('still: %s', (s, code) => expect(found(s)).toEqual([code]));

  it("doesn't count the studio's own retention lines as a ban list", () => {
    const people: GuideShot = {
      ...shot,
      pictures: ['A', 'B', 'C'].map((name) => ({
        name,
        kind: 'character',
        exact_words: name,
        sheet: name === 'C',
      })),
    };
    const bans = (retention: string) =>
      checkPrompt({ retention }, people).warnings.filter((w) => w.code === 'BAN_LIST');
    expect(bans(retentionFor(people))).toEqual([]);
    expect(bans(`${retentionFor(people)}\nno hats, no text, never a logo`)).toHaveLength(1);
  });

  it('leaves out what only the filmmaker can settle', () => {
    const w = (code: string) => ({ code, message: code });
    expect(
      forRewrite({ problems: [w('UNTAGGED_REF')], warnings: [w('NO_VOICE'), w('CUT_PACE')] }),
    ).toEqual({ problems: [w('UNTAGGED_REF')], warnings: [w('CUT_PACE')] });
  });
});
