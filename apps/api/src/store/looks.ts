import { and, eq } from 'drizzle-orm';
import {
  bodyOf,
  clothesOff,
  garmentsMissing,
  nameList,
  showsClothes,
  tagNames,
  type PreflightProblem,
  type SceneLook,
  type SetSceneLookBody,
  type Shot,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { assets, assetVersions, projectAssets, sceneLooks, shotRefs, shots } from '../db/schema.js';
import { badRequest, notFound, now } from '../lib/http.js';
import { nameIn, otherPictures, shotDtos, wordsFor } from './shots.js';

/**
 * What characters wear is settled once for a scene, by picking one of their library pictures.
 * Every shot of the scene then sends that picture, and no card or prompt says anything else.
 */

/** Someone, or a part of them, whose picture shows clothes. */
type Worn = {
  asset_id: string;
  name: string;
  names: string[];
  kind: string;
  /** The names of the pictures beside the usual one. */
  pictures: string[];
  words: (picture: string) => string;
};

function wornIn(db: Db, projectId: string): Worn[] {
  const all = db
    .select({ asset: assets, pin: projectAssets, version: assetVersions })
    .from(projectAssets)
    .innerJoin(assets, eq(assets.id, projectAssets.assetId))
    .innerJoin(
      assetVersions,
      and(
        eq(assetVersions.assetId, projectAssets.assetId),
        eq(assetVersions.version, projectAssets.version),
      ),
    )
    .where(eq(projectAssets.projectId, projectId))
    .all()
    .map(({ asset, pin, version }) => ({
      asset_id: asset.id,
      name: nameIn(pin, asset),
      names: [...new Set([nameIn(pin, asset), ...pin.names, asset.name])],
      kind: asset.kind,
      pictures: otherPictures(asset, version).map((v) => v.name),
      words: (picture: string) => wordsFor(version, picture),
    }));
  return all.filter((a) => showsClothes(a, all));
}

const at = (projectId: string, part: string, assetId: string) =>
  and(
    eq(sceneLooks.projectId, projectId),
    eq(sceneLooks.part, part),
    eq(sceneLooks.assetId, assetId),
  );

/** The looks of a project's scenes, by part. */
export function sceneLooksOf(db: Db, projectId: string): Map<string, SceneLook[]> {
  const out = new Map<string, SceneLook[]>();
  const rows = db.select().from(sceneLooks).where(eq(sceneLooks.projectId, projectId)).all();
  for (const r of rows)
    out.set(r.part, [
      ...(out.get(r.part) ?? []),
      { asset_id: r.assetId, picture: r.picture, story: r.story },
    ]);
  return out;
}

/** The picture chosen for an asset in a scene; null while there is no choice that still holds. */
const chosen = (looks: SceneLook[], a: Worn): string | null => {
  const picture = looks.find((l) => l.asset_id === a.asset_id)?.picture ?? null;
  return picture === null || !picture || a.pictures.includes(picture) ? picture : null;
};

/** Writes down that the story dresses someone in what their picture doesn't show. */
function askLook(db: Db, projectId: string, part: string, assetId: string, story: string) {
  const said = story.trim().slice(0, 300);
  db.insert(sceneLooks)
    .values({ projectId, part, assetId, picture: null, story: said, updatedAt: now() })
    .onConflictDoUpdate({
      target: [sceneLooks.projectId, sceneLooks.part, sceneLooks.assetId],
      set: { picture: null, story: said, updatedAt: now() },
    })
    .run();
}

/**
 * Settles what someone wears in a scene: every shot of it that has them now sends that picture.
 * Prompts and takes stay as they are.
 */
export function setSceneLook(db: Db, projectId: string, body: SetSceneLookBody) {
  const a = wornIn(db, projectId).find((x) => x.asset_id === body.asset_id);
  if (!a) throw notFound('Character');
  if (body.picture && !a.pictures.includes(body.picture))
    throw badRequest({
      code: 'NO_PICTURE',
      message: `${a.name} has no picture called ${body.picture}.`,
      asset_id: a.asset_id,
    });
  db.transaction((tx) => {
    const { picture } = body;
    if (picture === null) {
      tx.delete(sceneLooks)
        .where(at(projectId, body.part, a.asset_id))
        .run();
      return;
    }
    const set = { picture, updatedAt: now() };
    tx.insert(sceneLooks)
      .values({ projectId, part: body.part, assetId: a.asset_id, story: '', ...set })
      .onConflictDoUpdate({
        target: [sceneLooks.projectId, sceneLooks.part, sceneLooks.assetId],
        set,
      })
      .run();
    const mine = tx
      .select({ id: shots.id, revision: shots.revision, picture: shotRefs.picture })
      .from(shots)
      .innerJoin(shotRefs, eq(shotRefs.shotId, shots.id))
      .where(
        and(
          eq(shots.projectId, projectId),
          eq(shots.part, body.part),
          eq(shotRefs.assetId, a.asset_id),
        ),
      )
      .all();
    for (const s of mine) {
      if (s.picture === picture) continue;
      tx.update(shotRefs)
        .set({ picture })
        .where(and(eq(shotRefs.shotId, s.id), eq(shotRefs.assetId, a.asset_id)))
        .run();
      tx.update(shots)
        .set({ revision: s.revision + 1, updatedAt: now() })
        .where(eq(shots.id, s.id))
        .run();
    }
  });
}

/** The picture a scene's shots use for an asset, when that was chosen. */
export function lookFor(db: Db, projectId: string, part: string, assetId: string) {
  return (
    db
      .select()
      .from(sceneLooks)
      .where(at(projectId, part, assetId))
      .get()?.picture ?? null
  );
}

/** A scene whose last shot moves to a new part takes its looks along. */
export function moveLooks(db: Db, projectId: string, from: string, to: string) {
  const has = new Set((sceneLooksOf(db, projectId).get(to) ?? []).map((l) => l.asset_id));
  for (const l of sceneLooksOf(db, projectId).get(from) ?? [])
    if (!has.has(l.asset_id))
      db.update(sceneLooks)
        .set({ part: to })
        .where(at(projectId, from, l.asset_id))
        .run();
}

export type ClothesAsk = { asset_id: string; name: string; story: string };

const cardWords = (s: Shot) => (s.card ? Object.values(s.card).join('\n') : '');

/**
 * Who is dressed, in the words of these shots, in clothes that their picture doesn't show, and
 * whose look the filmmaker hasn't chosen for the scene. `told` is what the model read in the
 * story. Each is written down, so the choice waits on Direct.
 */
export function clothesToSettle(
  db: Db,
  projectId: string,
  part: string,
  list: Shot[],
  told: { character: string; story_says: string }[] = [],
): ClothesAsk[] {
  const looks = sceneLooksOf(db, projectId).get(part) ?? [];
  const cast = wornIn(db, projectId).filter((a) => a.kind === 'character');
  const open = cast.filter((a) => chosen(looks, a) === null);
  const asks = new Map<string, string>();
  for (const t of told) {
    const name = t.character.trim().toLowerCase();
    const a = open.find((x) => x.names.some((n) => n.toLowerCase() === name));
    if (a && t.story_says.trim()) asks.set(a.asset_id, t.story_says.trim());
  }
  for (const s of list) {
    const here = cast.map((a) => s.refs.find((r) => r.asset_id === a.asset_id));
    // Cards come before the pictures, so a new shot goes by the usual ones.
    const none = !here.some(Boolean);
    const words = new Map(
      cast.flatMap((a, i) =>
        (here[i] || none) && open.includes(a)
          ? [[i + 1, a.words(here[i]?.picture ?? '')] as const]
          : [],
      ),
    );
    if (!words.size) continue;
    const text = tagNames(`${s.description}\n${cardWords(s)}`, cast);
    for (const { tag, words: said } of clothesOff(text, words)) {
      const a = cast[tag - 1]!;
      if (!asks.has(a.asset_id)) asks.set(a.asset_id, said.join(', '));
    }
  }
  // One that was asked before and is still open.
  for (const l of looks) {
    const a = open.find((x) => x.asset_id === l.asset_id);
    const on = list.some((s) => s.refs.some((r) => r.asset_id === l.asset_id));
    if (a && l.story && on && !asks.has(a.asset_id)) asks.set(a.asset_id, l.story);
  }
  return [...asks].map(([asset_id, story]) => {
    askLook(db, projectId, part, asset_id, story);
    return { asset_id, name: cast.find((a) => a.asset_id === asset_id)!.name, story };
  });
}

/** What to tell whoever wanted cards or a prompt before the clothes were settled. */
export const askText = (asks: ClothesAsk[]) =>
  `${asks.map((a) => `The story has ${a.name} in “${a.story}”, which the library picture doesn't show.`).join(' ')} Choose what ${nameList(asks.map((a) => a.name))} ${asks.length === 1 ? 'wears' : 'wear'} in this scene under Clothes on Direct, or add a view with those clothes in the Library first.`;

/** The settled clothes of a scene, for the model that writes its cards. */
export function looksText(db: Db, projectId: string, part: string): string {
  const looks = sceneLooksOf(db, projectId).get(part) ?? [];
  const cast = wornIn(db, projectId).filter((a) => a.kind === 'character' && a.words(''));
  if (!cast.length) return '';
  const settled = cast.filter((a) => chosen(looks, a) !== null);
  const open = cast.filter((a) => chosen(looks, a) === null);
  return [
    `Clothes come only from the library pictures. Never name a garment, its color or its cloth on a card.`,
    settled.length &&
      `The filmmaker chose what these wear in this scene, whatever the story says:\n${settled.map((a) => `- ${a.name}: ${a.words(chosen(looks, a)!)}`).join('\n')}`,
    open.length &&
      `Not chosen yet: ${open.map((a) => a.name).join(', ')}. First compare what the story and the shots of this scene have each of them wear with their words in the library. If a garment differs, or their picture is soaked, torn or dirty where this scene has them clean and dry, list them in "clothes", with the name as given here and the story's own words for the clothes in "story_says". When "clothes" lists anyone, write nothing else: leave every other field empty and "shots" an empty list, because the filmmaker chooses first. When the story says nothing about someone's clothes, don't list them.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** For the prompt writer: the pictures dress people, not the cards or the description. */
export function clothesBrief(shot: Shot): string | undefined {
  const cast = shot.refs.filter((r) => r.role === 'picture' && r.kind === 'character');
  if (!cast.length) return undefined;
  return `Clothes come only from the reference pictures. Never say what ${nameList(cast.map((r) => r.name))} ${cast.length === 1 ? 'wears' : 'wear'} in any field: no garment, color or cloth. This wins over the cards, the description and the shots beside this one, so leave out any clothes they name. If a hand needs a pocket or a sleeve, write only "pocket" or "sleeve". What happens to the clothes in the shot, like getting wet, torn or dirty, may be said as "the clothes of <Subject N>". People without a reference picture may be described.`;
}

const pictureName = (p: string) => (p ? `“${p}”` : 'the usual picture');

/** What keeps a shot from rendering with its characters dressed as in the rest of the scene. */
export function lookProblems(db: Db, shot: Shot): PreflightProblem[] {
  const all = wornIn(db, shot.project_id);
  const looks = sceneLooksOf(db, shot.project_id).get(shot.part) ?? [];
  const mine = shot.refs.flatMap((ref) => {
    const a = all.find((x) => x.asset_id === ref.asset_id);
    return a ? [{ a, picture: ref.picture ?? '' }] : [];
  });
  if (!mine.length) return [];
  const out: PreflightProblem[] = [];
  let scene: Shot[] | undefined;
  for (const { a, picture } of mine) {
    const look = chosen(looks, a);
    const story = looks.find((l) => l.asset_id === a.asset_id)?.story;
    if (look !== null) {
      if (look !== picture)
        out.push({
          code: 'LOOK_MISMATCH',
          message: `This shot uses ${pictureName(picture)} of ${a.name}, but the scene uses ${pictureName(look)}. Choose one for the scene under Clothes on Direct. If the clothes change partway, give the later shots a part of their own.`,
        });
      continue;
    }
    if (story) {
      out.push({
        code: 'LOOK_NEEDED',
        message: askText([{ asset_id: a.asset_id, name: a.name, story }]),
      });
      continue;
    }
    // Shots without a part are the whole film, where clothes do change.
    if (!shot.part || !a.pictures.length) continue;
    scene ??= shotDtos(db, shot.project_id).filter((s) => s.part === shot.part);
    const other = scene.find((s) =>
      s.refs.some((r) => r.asset_id === a.asset_id && (r.picture ?? '') !== picture),
    );
    if (other)
      out.push({
        code: 'LOOK_MIXED',
        message: `This shot uses ${pictureName(picture)} of ${a.name}, but ${other.code} in the same scene uses ${pictureName(other.refs.find((r) => r.asset_id === a.asset_id)!.picture ?? '')}. Choose one for the scene under Clothes on Direct.`,
      });
  }
  for (const { a, picture } of mine) {
    const who = bodyOf(a, all);
    if (!who) continue;
    const seen = mine.find((m) => m.a === who)?.picture ?? '';
    const off = garmentsMissing(a.words(picture), who.words(chosen(looks, who) ?? seen));
    if (off.length)
      out.push({
        code: 'CLOSEUP_CLOTHES',
        message: `The picture of ${a.name} shows “${off.join(', ')}”, which ${who.name} doesn't wear in this scene. Add a view of ${a.name} in the same clothes as ${who.name}, or take it off the shot.`,
      });
  }
  return out;
}

/** Clothes a shot's card names that its characters' pictures don't show. */
export function cardClothes(db: Db, shot: Shot): string[] {
  if (!shot.card) return [];
  const cast = wornIn(db, shot.project_id).filter((a) => a.kind === 'character');
  const words = new Map(
    cast.flatMap((a, i) => {
      const r = shot.refs.find((x) => x.asset_id === a.asset_id);
      return r ? [[i + 1, a.words(r.picture ?? '')] as const] : [];
    }),
  );
  return clothesOff(tagNames(cardWords(shot), cast), words).flatMap((x) => x.words);
}
