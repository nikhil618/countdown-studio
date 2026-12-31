import { describe, expect, it } from 'vitest';
import { tagPeople } from './cast.js';
import { checkPrompt, type GuideShot } from './promptguide.js';
import { heardIn } from './voices.js';

const kai = { person: true, voiced: true, seen: true };
const hound = { person: true, voiced: false, seen: true };
const pipe = { person: false, voiced: false, seen: true };
const heard = (text: string, cast = [kai, hound, pipe]) => [...heardIn(text, cast).keys()];

describe('who is heard', () => {
  it.each([
    'A close-up on <Subject 1>, whose head is thrown back in a scream.',
    '<Subject 1> (S1) screams in pain, in the voice referenced from <Audio 1>.',
    '<Subject 1> kicks <Subject 2> away and screams.',
    '<Subject 1> swings <Subject 3> with a grunt.',
    'The teeth of <Subject 2> catch the sleeve of <Subject 1> and tear it open, he shouts, and his elbow drives down.',
    'A laugh breaks out of <Subject 1> and turns into crying.',
    '<Subject 1> bends over the lamp, humming.',
    'With the lips of <Subject 1> closed, the inner voice of <Subject 1> (S2) is heard, <d>[English] No.</d>',
    'He gasps for air.',
  ])('someone: %s', (s) => expect(heard(s)).toEqual([0]));

  it.each([
    'The iron of <Subject 3> bends with a groan as <Subject 1> strains against the weight.',
    '<Subject 1> rams <Subject 3> into its open jaws and the teeth scream on the iron.',
    '<Subject 2> screams and rears up under <Subject 1>.',
    '<Subject 1> kneels while people run and shout around him.',
    '<Subject 1> looks up as a dog whimpers up there.',
    '<Subject 1> throws a wave of fire at creatures like <Subject 2>, which scatter and shriek.',
    '<Subject 1> stands under a humming lamp.',
    '<Subject 1> swallows a scream.',
    '<Subject 1> pulls the brake with a scream of metal.',
    '<Subject 1> (looking up) hears <d>[English] Stop laughing!</d>',
    'A wet snort echoes from the dark and he goes still.',
  ])('nobody with a voice: %s', (s) => expect(heard(s)).toEqual([]));

  it('reads names, lines and thoughts in a description', () => {
    const people = ['Kai Mercer', 'June Mercer'];
    const by = (text: string) => heard(tagPeople(text, people, ["June's Workshop"]), [kai, kai]);
    expect(by('View 4: Close on Kai, screaming.')).toEqual([0]);
    expect(by('KAI (thought, mouth closed): "Forty-one days."')).toEqual([]);
    expect(by('Kai (thought, mouth closed): "Forty-one days."')).toEqual([0]);
    expect(by('June looks at Kai and says, "Not yet."')).toEqual([1]);
    expect(by("Kai sits in June's Workshop. No dialogue.")).toEqual([]);
  });
});

describe('the check on a prompt', () => {
  const shot = (voices: GuideShot['voices']): GuideShot => ({
    duration_s: 8,
    frame_shape: '16:9',
    pictures: [{ name: 'Kai', kind: 'character', exact_words: 'a boy', voice: 'VOICE_kai' }],
    voices,
  });
  const codes = (description: string, voices: GuideShot['voices']) =>
    checkPrompt({ description }, shot(voices))
      .warnings.map((w) => w.code)
      .filter((c) => c.includes('VOICE'));
  const scream = '[Shot 1] <Subject 1> (S1) screams in pain';

  it('wants the voice on the shot, and used', () => {
    expect(codes(`${scream}.`, [])).toEqual(['SOUND_WITHOUT_VOICE']);
    expect(codes(`${scream}.`, [{ name: 'VOICE_june' }])).toEqual(['SOUND_WITHOUT_VOICE']);
    expect(codes(`${scream}.`, [{ name: 'VOICE_kai' }])).toEqual(['VOICE_NOT_USED']);
    expect(
      codes(`${scream}, in the voice referenced from <Audio 1>.`, [{ name: 'VOICE_kai' }]),
    ).toEqual([]);
  });
});
