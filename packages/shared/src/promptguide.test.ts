import { describe, expect, it } from 'vitest';
import {
  checkPrompt,
  isLegacyPrompt,
  joinPromptSections,
  sectionsFor,
  studioSections,
  repairPrompt,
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
  ...studioSections(shot),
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
    const s = studioSections({ ...shot, voices: [{ name: 'Hero voice' }] });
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
      ...studioSections(was),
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
      expect(r.sections!.refmap).toBe(studioSections(shot).refmap);
      expect(r.sections!.identity).toContain('<Subject 3> is Grate From Below words.');
      expect(checkPrompt(r.sections, shot).problems).toEqual([]);
      // Saving the repaired prompt and reading it again changes nothing.
      expect(repairPrompt(r.sections, shot).repairs).toEqual([]);
    });

    it('never points a tag at another asset when its own is gone', () => {
      const shot = at([kai, bag, grate]);
      const r = repairPrompt(written('<Subject 1> looks down <Subject 2>.'), shot);
      expect(r.sections!.action).toBe('<Subject 1> looks down <Subject 5>.');
      expect(checkPrompt(r.sections, shot).problems.map((p) => p.code)).toEqual([
        'UNKNOWN_SUBJECT',
      ]);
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
    const p = { ...studioSections(swapped), action: good().action };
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
      ...studioSections(place),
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
      ...studioSections(two),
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
    const c = checkPrompt({ ...studioSections(s), action: '<Subject 1> drips.' }, s);
    expect(codes(c)).toEqual({ problems: [], warnings: ['NO_EXACT_WORDS'] });
  });

  it('checks nothing when no prompt is written', () => {
    expect(codes(checkPrompt(null, shot))).toEqual({ problems: [], warnings: [] });
  });
});
