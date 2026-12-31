import type { ProjectAsset, Shot } from './models.js';

const words = (name: string) => name.match(/[\p{L}\p{N}'’-]+/gu) ?? [];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const whole = (s: string, flags = 'u') =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escape(s)}(?![\\p{L}\\p{N}])`, flags);

/**
 * The characters a shot's card puts in the frame whose picture isn't on the shot. H3 never sees
 * them, so it makes up a stranger. Reads the framing and the action, which say what the camera
 * sees. `beside` are the shots it is one take with: their frames already show who is in them.
 */
export function missingCast(
  shot: Pick<Shot, 'card' | 'refs'>,
  assets: readonly Pick<ProjectAsset, 'asset_id' | 'kind' | 'name'>[],
  beside: readonly Pick<Shot, 'refs'>[] = [],
): { asset_id: string; name: string }[] {
  if (!shot.card) return [];
  const here = new Set([shot, ...beside].flatMap((s) => s.refs.map((r) => r.asset_id)));
  // A voice is often named after its speaker, so its name says nothing about who is seen.
  const seen = assets.filter((a) => a.kind !== 'voice' && a.kind !== 'music');
  const cast = assets.filter((a) => a.kind === 'character');
  // "June's Workshop" is the place, not June.
  let text = `${shot.card.framing}\n${shot.card.action}`;
  for (const a of seen) if (a.kind !== 'character') text = text.replace(whole(a.name, 'giu'), ' ');
  return cast
    .filter((a) => !here.has(a.asset_id))
    .filter((a) => {
      if (whole(a.name, 'iu').test(text)) return true;
      const others = seen
        .filter((o) => o.asset_id !== a.asset_id)
        .flatMap((o) => words(o.name).map((w) => w.toLowerCase()));
      return words(a.name).some((w) => {
        // A word that another name shares, like a surname, doesn't say who it is.
        if (w.length < 3 || others.includes(w.toLowerCase())) return false;
        // "Tunnel Creature" is "the creature" on a card; short words are too common for that.
        return whole(w).test(text) || (w.length > 4 && whole(w.toLowerCase()).test(text));
      });
    })
    .map((a) => ({ asset_id: a.asset_id, name: a.name }));
}

/** "June", "June and Kai", "June, Kai and Bo". */
export const nameList = (names: readonly string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/**
 * A description with each of these people's names as a tag: <Subject 1> is the first of them.
 * A first name counts when nobody else shares it. `things` are the names of places and props, so
 * "June's Workshop" isn't June.
 */
export function tagPeople(text: string, people: readonly string[], things: readonly string[] = []) {
  let out = text;
  for (const t of things) if (words(t).length > 1) out = out.replace(whole(t, 'giu'), ' ');
  const tag = (i: number) => `<Subject ${i + 1}>`;
  const longest = people
    .map((name, i) => ({ name, i }))
    .sort((a, b) => b.name.length - a.name.length);
  for (const { name, i } of longest) if (name) out = out.replace(whole(name, 'giu'), tag(i));
  people.forEach((name, i) => {
    const others = people
      .filter((_, n) => n !== i)
      .flatMap((n) => words(n).map((w) => w.toLowerCase()));
    for (const w of words(name))
      if (w.length > 2 && w.toLowerCase() !== 'subject' && !others.includes(w.toLowerCase()))
        out = out.replace(whole(w, 'gu'), tag(i));
  });
  return out;
}
