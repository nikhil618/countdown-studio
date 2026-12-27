import { describe, expect, it } from 'vitest';
import { ShotCard } from './cards.js';
import { missingCast } from './cast.js';

const asset = (kind: string, name: string) => ({ asset_id: name, kind, name }) as never;
const assets = [
  asset('character', 'Kai Mercer'),
  asset('character', 'June Mercer'),
  asset('character', 'Tunnel Creature'),
  asset('scene', "June's Workshop"),
  asset('scene', 'Sewer Tunnel'),
  asset('prop', 'Rusted Pipe'),
  asset('voice', 'VOICE_kai'),
  asset('voice', 'VOICE_june'),
];
const shot = (framing: string, refs: string[] = [], rest = {}) => ({
  card: ShotCard.parse({ framing, ...rest }),
  refs: refs.map((asset_id) => ({ asset_id })) as never,
});
const names = (...a: Parameters<typeof missingCast>) => missingCast(...a).map((x) => x.name);

describe('characters on a card without a picture', () => {
  it('finds them by full name, first name or what they are', () => {
    expect(
      names(shot('June at frame right with her back to camera', ['Kai Mercer']), assets),
    ).toEqual(['June Mercer']);
    expect(
      names(shot('', [], { action: "KAI MERCER falls. The creature's claw." }), assets),
    ).toEqual(['Kai Mercer', 'Tunnel Creature']);
  });

  it('is not fooled by places, props, shared words or lower-case look-alikes', () => {
    expect(
      names(shot("Wide shot of June's Workshop, a rusted pipe, the dark tunnel"), assets),
    ).toEqual([]);
    expect(names(shot('The mercer shop in june, a kaiser roll'), assets)).toEqual([]);
  });

  it('reads only what the camera sees, and counts the frames of a joined shot', () => {
    expect(names(shot('The pool', [], { ends: 'Kai is off-frame' }), assets)).toEqual([]);
    const beside = [{ refs: [{ asset_id: 'Kai Mercer' }] as never }];
    expect(names(shot("Close on Kai's hand"), assets, beside)).toEqual([]);
    expect(names({ card: null, refs: [] }, assets)).toEqual([]);
  });
});
