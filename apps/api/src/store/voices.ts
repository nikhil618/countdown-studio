import { heardIn, tagPeople, type ProjectAsset, type Shot } from '@studio/shared';
import type { Db } from '../db/index.js';
import { projectAssetList } from './projects.js';
import { setMaterials } from './shots.js';

/** H3 takes three voices. */
const MAX_VOICES = 3;

/** Each character's own voice, by the name this project gives it. */
export function voiceNames(db: Db, shot: Shot): Map<string, string> {
  if (!shot.refs.some((r) => r.kind === 'character')) return new Map();
  const all = projectAssetList(db, shot.project_id);
  return new Map(
    all.flatMap((a) => {
      const voice = a.voice_id && all.find((v) => v.asset_id === a.voice_id);
      return voice ? [[a.asset_id, voice.name] as const] : [];
    }),
  );
}

/**
 * The characters a shot's description and card make heard, in a line, a thought or a sound like a
 * scream, whose own voice isn't on the shot.
 */
export function lackingVoice(db: Db, shot: Shot): ProjectAsset[] {
  const all = projectAssetList(db, shot.project_id);
  const people = all.filter((a) => a.kind === 'character');
  const on = (id: string | null) => shot.refs.some((r) => r.asset_id === id);
  if (!people.some((p) => p.voice_id && !on(p.voice_id))) return [];
  const things = all.filter((a) => a.kind === 'scene' || a.kind === 'prop').map((a) => a.name);
  const text = tagPeople(
    `${shot.description}\n${shot.card?.action ?? ''}`,
    people.map((p) => p.name),
    things,
  );
  const cast = people.map((p) => ({ person: true, voiced: !!p.voice_id, seen: on(p.asset_id) }));
  return [...heardIn(text, cast).keys()].map((i) => people[i]!).filter((p) => !on(p.voice_id));
}

/** Puts the voice of everyone who is heard on the shot, as far as H3's three slots go. */
export function addVoices(db: Db, shot: Shot): { shot: Shot; added: string[] } {
  const room = MAX_VOICES - shot.refs.filter((r) => r.role === 'voice').length;
  if (room < 1 || !shot.refs.some((r) => r.role === 'picture')) return { shot, added: [] };
  const lacking = lackingVoice(db, shot);
  // Two people can share a voice.
  const add = lacking
    .filter((p, i) => lacking.findIndex((x) => x.voice_id === p.voice_id) === i)
    .slice(0, room);
  if (!add.length) return { shot, added: [] };
  const refs = [
    ...shot.refs.map((r) => ({ asset_id: r.asset_id, role: r.role })),
    ...add.map((p) => ({ asset_id: p.voice_id!, role: 'voice' as const })),
  ];
  return {
    shot: setMaterials(db, shot.id, { expected_revision: shot.revision, refs }),
    added: add.map((p) => p.name),
  };
}
