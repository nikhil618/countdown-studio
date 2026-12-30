import { expect, it } from 'vitest';
import { bodyOf, clothesOff, garmentsIn, tagNames } from './clothes.js';

const KAI =
  'a lean young man, faded slate-blue zip hoodie zipped, over a thin heather-gray T-shirt, slim dark indigo jeans, worn gray-olive low-top sneakers';
const BROCK = 'a tall young man, crimson designer combat jacket, charcoal trousers, black shoes';
const off = (text: string, also?: string) =>
  clothesOff(
    text,
    new Map([
      [1, KAI],
      [2, BROCK],
    ]),
    { also, skip: new Set([3]) },
  );

it('finds clothes a look does not have, however the prompt says whose they are', () => {
  for (const text of [
    '<Subject 1> is on the left half in a dry, worn thrift-store jacket, facing right.',
    'White light washes over the jacket and face of <Subject 1>, whose eyes narrow.',
    "The hands go into <Subject 1>'s jacket pockets.",
    '<Subject 1>, a young man of 18, wears a denim jacket.',
    '<Subject 1> (appears in all shots): fully_preserved - the face is kept; here he wears a jacket.',
  ])
    expect(off(text), text).toMatchObject([{ tag: 1 }]);
  expect(
    off('<Subject 1> wears a worn, faded slate-blue denim jacket over a grey T-shirt.'),
  ).toEqual([{ tag: 1, words: ['worn faded slate-blue denim jacket'] }]);
  expect(
    off('<Subject 1>: fully_preserved - face kept; the clothes come from this shot, dry.'),
  ).toEqual([{ tag: 1, words: ['clothes come from this shot'] }]);
});

it('leaves alone what the look has, what others wear and what is not clothing', () => {
  for (const text of [
    '<Subject 1> pushes both hands into the front pocket of the slate-blue hoodie.',
    '<Subject 1> zips the soaked, soot-black hoodie.',
    'A teenager in a formal jacket brushes past the shoulder of <Subject 1>.',
    '<Subject 1> waits. The teenagers behind wear formal jackets.',
    '<Subject 1> looks at the blurred jacket hems of the teenagers.',
    '<Subject 1> faces right. The crimson jacket of Brock Hale <Subject 2> stays zipped.',
    '<Subject 1> pants hard as a coat of dust settles and the screen boots up.',
    '<Subject 1> lifts the torn jacket <Subject 3> to the lamp.',
    '<Subject 1> says, <d>[English] Nice jacket.</d>',
  ])
    expect(off(text), text).toEqual([]);
  expect(off('<Subject 1> wears a long coat.', 'a long black coat')).toEqual([]);
});

it('tells another color or cloth of the same garment', () => {
  expect(off('<Subject 2> wears a navy jacket.')).toHaveLength(1);
  expect(off('<Subject 2> wears a red leather jacket.')).toHaveLength(1);
  expect(off('<Subject 2> wears a sharp red jacket.')).toEqual([]);
});

it('says nothing about a look that names no clothes', () => {
  expect(clothesOff('<Subject 1> wears a coat.', new Map([[1, 'a lean man']]))).toEqual([]);
});

it('knows whose body a close-up shows', () => {
  const cast = ['Child Kai', 'Kai Mercer', 'Brock Hale'].map((name) => ({
    name,
    kind: 'character',
  }));
  const of = (name: string, kind = 'prop') => bodyOf({ name, kind }, cast)?.name;
  expect(of("Kai's Scarred Hands")).toBe('Kai Mercer');
  expect(of("Kai's Backpack")).toBeUndefined();
  expect(of("Rescuer's Hands")).toBeUndefined();
});

it('reads names on a card as the people they are', () => {
  const cast = [{ names: ['Kai Mercer'] }, { names: ['Child Kai'] }, { names: ['Brock Hale'] }];
  const text = tagNames('Kai, in a thrift-store jacket, passes Child Kai and Brock.', cast);
  expect(text).toBe('<Subject 1>, in a thrift-store jacket, passes <Subject 2> and <Subject 3>.');
  expect(garmentsIn(text)).toMatchObject([{ tag: 1, words: 'thrift-store jacket' }]);
});
