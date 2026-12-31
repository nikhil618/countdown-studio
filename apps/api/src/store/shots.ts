import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, ne, or } from 'drizzle-orm';
import type {
  AssetKind,
  CreateShotsBody,
  PatchShotBody,
  Shot,
  ShotMaterialsBody,
  ShotRef,
  ShotCard,
  ShotJoin,
  ShotStaging,
  ShotStatus,
  ShotStyle,
} from '@studio/shared';
import {
  cardOrNull,
  FULL_SHEET,
  ON_POD_STATUSES,
  patternStyle,
  repairPrompt,
  type PromptRepair,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assets,
  assetVersions,
  type AssetPicture,
  idempotency,
  jobs,
  problems,
  projectAssets,
  projects,
  shotRefs,
  shots,
} from '../db/schema.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { isAnswering } from '../llm/director.js';
import { cardFit, cardStale, type CardFit } from './cardfit.js';
import { cardsMark, saveSceneCard, sceneCard } from './cards.js';
import { lookFor, moveLooks } from './looks.js';
import { codesFor } from './codes.js';
import { deleteConversation, boardKey, directorKey } from './conversations.js';
import { shotJoins } from './joins.js';
import { fileUrl } from './library.js';
import { touch } from './projects.js';
import { storyboardJobIds } from './storyboards.js';

type ShotRow = typeof shots.$inferSelect;

/** Every shot of a project, in order, with codes and resolved refs. */
export function shotDtos(db: Db, projectId: string): Shot[] {
  const rows = db
    .select()
    .from(shots)
    .where(eq(shots.projectId, projectId))
    .orderBy(asc(shots.position))
    .all();
  if (rows.length === 0) return [];
  const codes = codesFor(rows);
  const refs = db
    .select({ ref: shotRefs, asset: assets, pin: projectAssets, version: assetVersions })
    .from(shotRefs)
    .innerJoin(assets, eq(assets.id, shotRefs.assetId))
    .leftJoin(
      projectAssets,
      and(eq(projectAssets.assetId, shotRefs.assetId), eq(projectAssets.projectId, projectId)),
    )
    .innerJoin(
      assetVersions,
      and(
        eq(assetVersions.assetId, shotRefs.assetId),
        // Refs resolve to the version the project pins (unpinning is refused while used).
        eq(assetVersions.version, projectAssets.version),
      ),
    )
    .where(
      inArray(
        shotRefs.shotId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(shotRefs.position))
    .all();
  const frameShape = frameShapeOf(db, projectId);
  const joins = shotJoins(db, rows, codes);
  const speakers = speakersIn(db, projectId);
  const out = rows.map((r) =>
    toDto(
      r,
      codes.get(r.id)!,
      frameShape,
      refs.filter((x) => x.ref.shotId === r.id),
      speakers,
      joins.get(r.id) ?? null,
    ),
  );
  return out.map((s, i) => ({ ...s, card_stale: cardStale(out, i, rows[i]!.cardFit ?? null) }));
}

type Version = typeof assetVersions.$inferSelect;

/** A character's sheet with every side and the face, when it has one: its cover or another view. */
const fullSheet = (
  asset: { kind: string },
  version: Pick<Version, 'cover' | 'sha256' | 'views'>,
) =>
  asset.kind !== 'character'
    ? undefined
    : version.cover === FULL_SHEET
      ? version
      : version.views.find((v) => v.name === FULL_SHEET);

/** The other pictures a shot can use instead of the usual one. */
export const otherPictures = (
  asset: { kind: string },
  version: Pick<Version, 'cover' | 'sha256' | 'views'>,
): AssetPicture[] => version.views.filter((v) => v !== fullSheet(asset, version));

/** The picture picked for a shot, while the asset still has it. */
export const pickedPicture = (
  asset: { kind: string },
  version: Pick<Version, 'cover' | 'sha256' | 'views'>,
  name: string,
) => (name ? otherPictures(asset, version).find((v) => v.name === name) : undefined);

/** The exact words that go with the picture a shot uses. */
export const wordsFor = (version: Pick<Version, 'exactWords' | 'views'>, picture?: string) =>
  (picture && version.views.find((v) => v.name === picture)?.words) || version.exactWords;

/** The one picture a shot sends: the one picked, or a character's full sheet, or else its look. */
function shotPicture(
  asset: { kind: string },
  version: Version,
  name: string,
): Pick<ShotRef, 'url' | 'picture' | 'sheet'> {
  const picked = pickedPicture(asset, version, name);
  if (picked)
    return {
      url: fileUrl(picked.sha256),
      picture: picked.name,
      ...(picked.sheet && { sheet: true }),
    };
  const sheet = fullSheet(asset, version);
  return { url: fileUrl((sheet ?? version).sha256), ...(sheet && { sheet: true }) };
}

type RefRow = {
  ref: typeof shotRefs.$inferSelect;
  asset: typeof assets.$inferSelect;
  pin: typeof projectAssets.$inferSelect | null;
  version: Version;
};

/** What a project calls an asset: its own name for it, or the library's. */
export const nameIn = (pin: { names: string[] } | null, asset: { name: string }) =>
  pin?.names[0] ?? asset.name;

type Speaker = { voiceId: string; assetId: string; name: string };

/** The project's characters that have a voice. */
const speakersIn = (db: Db, projectId: string): Speaker[] =>
  db
    .select({ asset: assets, pin: projectAssets })
    .from(projectAssets)
    .innerJoin(assets, eq(assets.id, projectAssets.assetId))
    .where(and(eq(projectAssets.projectId, projectId), isNotNull(assets.voiceId)))
    .orderBy(asc(assets.name))
    .all()
    .map(({ asset, pin }) => ({
      voiceId: asset.voiceId!,
      assetId: asset.id,
      name: nameIn(pin, asset),
    }));

/** Whose voice a file is. When characters share one, the one on the shot comes first. */
const speakerOf = (voiceId: string, speakers: Speaker[], refs: RefRow[]) => {
  const all = speakers.filter((s) => s.voiceId === voiceId);
  return (all.find((s) => refs.some((r) => r.asset.id === s.assetId)) ?? all[0])?.name;
};

const fitPrompt = (r: ShotRow, frameShape: string, refs: RefRow[], speakers: Speaker[]) =>
  repairPrompt(r.promptSections ?? null, {
    duration_s: r.durationS,
    frame_shape: frameShape,
    pictures: refs
      .filter((x) => x.ref.role === 'picture')
      .map((x) => {
        const { sheet, picture } = shotPicture(x.asset, x.version, x.ref.picture);
        return {
          name: nameIn(x.pin, x.asset),
          kind: x.asset.kind,
          exact_words: wordsFor(x.version, picture),
          ...(sheet && { sheet }),
        };
      }),
    voices: refs
      .filter((x) => x.ref.role === 'voice')
      .map((x) => ({
        name: nameIn(x.pin, x.asset),
        of: speakerOf(x.asset.id, speakers, refs),
      })),
  });

/** What was put right in a shot's saved prompt to make it fit, for the issue log. */
export function promptRepairs(db: Db, id: string): PromptRepair[] {
  const r = shotRow(db, id);
  const refs = db
    .select({ ref: shotRefs, asset: assets, pin: projectAssets, version: assetVersions })
    .from(shotRefs)
    .innerJoin(assets, eq(assets.id, shotRefs.assetId))
    .leftJoin(
      projectAssets,
      and(eq(projectAssets.assetId, shotRefs.assetId), eq(projectAssets.projectId, r.projectId)),
    )
    .innerJoin(
      assetVersions,
      and(
        eq(assetVersions.assetId, shotRefs.assetId),
        eq(assetVersions.version, projectAssets.version),
      ),
    )
    .where(eq(shotRefs.shotId, id))
    .orderBy(asc(shotRefs.position))
    .all();
  return fitPrompt(r, frameShapeOf(db, r.projectId), refs, speakersIn(db, r.projectId)).repairs;
}

const frameShapeOf = (db: Db, projectId: string) =>
  db.select({ f: projects.frameShape }).from(projects).where(eq(projects.id, projectId)).get()?.f ??
  '16:9';

function toDto(
  r: ShotRow,
  code: string,
  frameShape: string,
  refs: RefRow[],
  speakers: Speaker[],
  join: ShotJoin | null,
): Shot {
  return {
    id: r.id,
    project_id: r.projectId,
    code,
    position: r.position,
    part: r.part,
    title: r.title,
    description: r.description,
    duration_s: r.durationS,
    style: r.style,
    status: r.status as ShotStatus,
    // Saved prompts are fitted to the shot and the library as they are now.
    prompt_sections: fitPrompt(r, frameShape, refs, speakers).sections,
    staging: r.staging ?? null,
    card: r.card ?? null,
    card_stale: null,
    refs: refs.map((x) => {
      const of = x.ref.role === 'voice' && speakerOf(x.asset.id, speakers, refs);
      return {
        asset_id: x.asset.id,
        role: x.ref.role as 'picture' | 'voice',
        name: nameIn(x.pin, x.asset),
        kind: x.asset.kind as AssetKind,
        version: x.version.version,
        ...shotPicture(x.asset, x.version, x.ref.picture),
        ...(of && { voice_of: of }),
      };
    }),
    cut_job_id: r.cutJobId ?? null,
    join,
    hold_look: r.holdLook,
    revision: r.revision,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

function shotRow(db: Db, id: string): ShotRow {
  const r = db.select().from(shots).where(eq(shots.id, id)).get();
  if (!r) throw notFound('Shot');
  return r;
}

export function getShot(db: Db, id: string): Shot {
  const r = shotRow(db, id);
  return shotDtos(db, r.projectId).find((s) => s.id === id)!;
}

function checkRevision(r: ShotRow, expected: number) {
  if (r.revision !== expected) {
    throw conflict({
      code: 'STALE_REVISION',
      message: 'The shot changed since you loaded it.',
      revision: r.revision,
    });
  }
}

/** Renumbers positions 0..n-1 in the given order. */
function writeOrder(db: Db, ids: string[]) {
  ids.forEach((id, i) => db.update(shots).set({ position: i }).where(eq(shots.id, id)).run());
}

function orderedIds(db: Db, projectId: string): string[] {
  return db
    .select({ id: shots.id })
    .from(shots)
    .where(eq(shots.projectId, projectId))
    .orderBy(asc(shots.position))
    .all()
    .map((r) => r.id);
}

/**
 * Creates one or more shots. Idempotent on `request_id`: repeating the same request returns
 * the same shots; reusing the id with different input is a 409.
 */
export function createShots(
  db: Db,
  projectId: string,
  body: CreateShotsBody & {
    shots: {
      part: string;
      title: string;
      description: string;
      duration_s: number;
      style?: ShotStyle;
    }[];
  },
) {
  const key = `${projectId}:shots:${body.request_id}`;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        a: body.after_shot_id ?? null,
        s: body.shots,
        ...(body.before_shot_id && { b: body.before_shot_id }),
        ...(body.one_take && { t: true }),
      }),
    )
    .digest('hex');
  const ids = db.transaction((tx) => {
    const prior = tx.select().from(idempotency).where(eq(idempotency.key, key)).get();
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw conflict({
          code: 'REQUEST_ID_REUSED',
          message: 'This request_id was used with different input.',
        });
      }
      return { ids: prior.response as string[], deduplicated: true };
    }
    const project = tx.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!project) throw notFound('Project');
    const order = orderedIds(tx as unknown as Db, projectId);
    let at = order.length;
    if (body.after_shot_id) {
      const i = order.indexOf(body.after_shot_id);
      if (i < 0) throw badRequest('after_shot_id is not a shot in this project');
      at = i + 1;
    }
    if (body.before_shot_id) {
      const i = order.indexOf(body.before_shot_id);
      if (i < 0) throw badRequest('before_shot_id is not a shot in this project');
      if (body.after_shot_id && i !== at)
        throw badRequest('before_shot_id must be the shot right after after_shot_id');
      at = i;
    }
    const besideId = body.after_shot_id ?? body.before_shot_id;
    if (body.one_take && !besideId)
      throw badRequest('Name the shot to play as one take with, before or after');
    const beside = body.one_take ? shotRow(tx as unknown as Db, besideId!) : undefined;
    const t = now();
    const created = body.shots.map((s) => {
      const id = newId('shot');
      tx.insert(shots)
        .values({
          id,
          projectId,
          position: 0,
          part: s.part || (beside?.part ?? ''),
          title: s.title,
          description: s.description,
          durationS: s.duration_s,
          style: s.style ?? (body.one_take ? 'take' : patternStyle(project.pattern)),
          createdAt: t,
          updatedAt: t,
        })
        .run();
      return id;
    });
    order.splice(at, 0, ...created);
    writeOrder(tx as unknown as Db, order);
    if (beside) oneTake(tx as unknown as Db, created, beside, body);
    tx.insert(idempotency).values({ key, fingerprint, response: created, createdAt: t }).run();
    touch(tx as unknown as Db, projectId);
    return { ids: created, deduplicated: false };
  });
  const all = shotDtos(db, projectId);
  return {
    shots: ids.ids.map((id) => all.find((s) => s.id === id)!),
    deduplicated: ids.deduplicated,
  };
}

/**
 * Joins new shots into one take with the shots around them, and gives them that shot's
 * references. Its place picture stays off: the joined frames already show the place.
 */
function oneTake(
  db: Db,
  created: string[],
  beside: ShotRow,
  at: { after_shot_id?: string; before_shot_id?: string },
) {
  const join = (id: string, prev: string, kind: 'continues' | 'led_into', prompted = true) =>
    db.update(shots).set({ join: { prev, kind, prompted } }).where(eq(shots.id, id)).run();
  const { after_shot_id: after, before_shot_id: before } = at;
  // Each new shot is made from the finished one, so before a shot the chain runs backwards.
  created.forEach((id, i) => {
    const prev = created[i - 1] ?? after;
    if (prev) join(id, prev, after ? 'continues' : 'led_into');
  });
  if (before) join(before, created.at(-1)!, 'led_into');
  const refs = db
    .select({ assetId: shotRefs.assetId, role: shotRefs.role, picture: shotRefs.picture })
    .from(shotRefs)
    .innerJoin(assets, eq(assets.id, shotRefs.assetId))
    .where(and(eq(shotRefs.shotId, beside.id), ne(assets.kind, 'scene')))
    .orderBy(asc(shotRefs.position))
    .all();
  if (refs.length)
    db.insert(shotRefs)
      .values(created.flatMap((shotId) => refs.map((r, position) => ({ shotId, position, ...r }))))
      .run();
}

/** A shot's new prompt was written with its joins in mind. */
function markPrompted(db: Db, r: ShotRow) {
  const order = orderedIds(db, r.projectId);
  const next = order[order.indexOf(r.id) + 1];
  const mark = (s: ShotRow, kind: string) => {
    if (s.join?.kind === kind && !s.join.prompted)
      db.update(shots)
        .set({ join: { ...s.join, prompted: true } })
        .where(eq(shots.id, s.id))
        .run();
  };
  mark(r, 'continues');
  if (next) mark(shotRow(db, next), 'led_into');
}

/** A scene whose last shot moves to a new part takes its card along. */
function followPart(db: Db, projectId: string, from: string, to: string) {
  const left = db
    .select({ id: shots.id })
    .from(shots)
    .where(and(eq(shots.projectId, projectId), eq(shots.part, from)))
    .get();
  if (!left) moveLooks(db, projectId, from, to);
  const card = sceneCard(db, projectId, from);
  if (left || !card || sceneCard(db, projectId, to)) return;
  saveSceneCard(db, projectId, to, card);
  saveSceneCard(db, projectId, from, null);
}

/** Whether the shot's cards changed after its prompt was saved, or came after it. */
export function cardsChanged(db: Db, id: string): boolean {
  const r = shotRow(db, id);
  const mark = cardsMark(db, r.projectId, r.part, r.card ?? null);
  return !!r.promptSections && !!mark && mark !== r.promptCards;
}

/** Saves what a shot's card was written for: the joins as they are now, or null for not known. */
export function markCardFit(db: Db, id: string, known = true) {
  const all = shotDtos(db, shotRow(db, id).projectId);
  const fit: CardFit | null = known
    ? cardFit(
        all,
        all.findIndex((s) => s.id === id),
      )
    : null;
  db.update(shots).set({ cardFit: fit }).where(eq(shots.id, id)).run();
}

export function patchShot(db: Db, id: string, body: PatchShotBody): Shot {
  db.transaction((tx) => {
    const r = shotRow(tx as unknown as Db, id);
    checkRevision(r, body.expected_revision);
    tx.update(shots)
      .set({
        ...(body.part !== undefined && { part: body.part }),
        ...(body.title !== undefined && { title: body.title }),
        ...(body.description !== undefined && { description: body.description }),
        // A new description can move the action or the camera, so the shot is planned again.
        ...(body.description !== undefined &&
          body.description !== r.description && { staging: null }),
        ...(body.staging !== undefined && { staging: body.staging }),
        ...(body.duration_s !== undefined && { durationS: body.duration_s }),
        ...(body.style !== undefined && { style: body.style }),
        ...(body.status !== undefined && { status: body.status }),
        ...(body.prompt_sections !== undefined && { promptSections: body.prompt_sections }),
        ...(body.card !== undefined && { card: cardOrNull(body.card as ShotCard | null) }),
        revision: r.revision + 1,
        updatedAt: now(),
      })
      .where(eq(shots.id, id))
      .run();
    if (body.part !== undefined && body.part !== r.part)
      followPart(tx as unknown as Db, r.projectId, r.part, body.part);
    if (body.prompt_sections) {
      markPrompted(tx as unknown as Db, r);
      const s = shotRow(tx as unknown as Db, id);
      tx.update(shots)
        .set({ promptCards: cardsMark(tx as unknown as Db, s.projectId, s.part, s.card ?? null) })
        .where(eq(shots.id, id))
        .run();
    }
    if (body.position !== undefined) {
      const order = orderedIds(tx as unknown as Db, r.projectId).filter((x) => x !== id);
      order.splice(Math.min(body.position, order.length), 0, id);
      writeOrder(tx as unknown as Db, order);
    }
    // Words changed elsewhere on the card, like the acting, don't settle how it joins.
    const card = body.card && cardOrNull(body.card as ShotCard);
    if (
      card &&
      (!r.card || (['framing', 'starts', 'ends'] as const).some((k) => card[k] !== r.card![k]))
    )
      markCardFit(tx as unknown as Db, id);
    touch(tx as unknown as Db, r.projectId);
  });
  return getShot(db, id);
}

/** Saves where the shot's action and camera are. It isn't an edit, so the revision stays. */
export function setStaging(db: Db, id: string, staging: ShotStaging): Shot {
  db.update(shots).set({ staging }).where(eq(shots.id, id)).run();
  return getShot(db, id);
}

/**
 * Deletes a shot for good, with its takes, its waiting renders, its own chat and its problems.
 * Clip files stay in the blob store. Refused while the Director is answering (it may be working
 * on this shot) or a render is on a pod.
 */
export function deleteShot(db: Db, id: string, expectedRevision: number) {
  const r = shotRow(db, id);
  checkRevision(r, expectedRevision);
  if (isAnswering(r.projectId)) {
    throw conflict({
      code: 'CHAT_BUSY',
      message: 'The Director is still answering. Stop it or wait, then delete.',
    });
  }
  const drawn = storyboardJobIds(db, id);
  const mine = or(eq(jobs.shotId, id), inArray(jobs.id, drawn));
  const onPod = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(mine, inArray(jobs.status, ON_POD_STATUSES)))
    .all();
  if (onPod.length) {
    throw conflict({
      code: 'SHOT_RENDERING',
      message: `${onPod.length} render${onPod.length === 1 ? ' is' : 's are'} still on a pod. Stop ${onPod.length === 1 ? 'it' : 'them'} in the Queue or wait for ${onPod.length === 1 ? 'it' : 'them'} to finish, then delete.`,
      job_ids: onPod.map((j) => j.id),
    });
  }
  const key = directorKey(r.projectId, id);
  db.transaction((tx) => {
    // Its chat takes its suggestions, star and debug rows along.
    deleteConversation(tx as unknown as Db, key);
    deleteConversation(tx as unknown as Db, boardKey(id));
    tx.delete(jobs).where(mine).run();
    tx.delete(problems).where(eq(problems.shotId, id)).run();
    tx.delete(shots).where(eq(shots.id, id)).run();
    writeOrder(tx as unknown as Db, orderedIds(tx as unknown as Db, r.projectId));
    touch(tx as unknown as Db, r.projectId);
  });
}

/** Replaces a shot's ordered refs. Every asset must already be brought into the project. */
export function setMaterials(db: Db, id: string, body: ShotMaterialsBody): Shot {
  db.transaction((tx) => {
    const r = shotRow(tx as unknown as Db, id);
    checkRevision(r, body.expected_revision);
    const ids = [...new Set(body.refs.map((x) => x.asset_id))];
    /** What the asset wears in this scene, for one that is new on the shot. */
    const looks = new Map<string, string>();
    if (ids.length) {
      const pinned = tx
        .select({ id: projectAssets.assetId, kind: assets.kind, version: assetVersions })
        .from(projectAssets)
        .innerJoin(assets, eq(assets.id, projectAssets.assetId))
        .innerJoin(
          assetVersions,
          and(
            eq(assetVersions.assetId, projectAssets.assetId),
            eq(assetVersions.version, projectAssets.version),
          ),
        )
        .where(and(eq(projectAssets.projectId, r.projectId), inArray(projectAssets.assetId, ids)))
        .all();
      const missing = ids.filter((x) => !pinned.some((p) => p.id === x));
      if (missing.length) {
        throw badRequest({
          code: 'ASSET_NOT_IN_PROJECT',
          message: 'Bring these assets into the project first.',
          asset_ids: missing,
        });
      }
      for (const p of pinned) {
        const look = lookFor(tx as unknown as Db, r.projectId, r.part, p.id);
        if (look && pickedPicture(p, p.version, look)) looks.set(p.id, look);
      }
      for (const ref of body.refs) {
        const pin = pinned.find((p) => p.id === ref.asset_id)!;
        const refKind = pin.kind;
        if (ref.picture && !pickedPicture(pin, pin.version, ref.picture))
          throw badRequest({
            code: 'NO_PICTURE',
            message: `The version this project uses has no picture called ${ref.picture}.`,
            asset_id: ref.asset_id,
          });
        if (refKind === 'music') {
          throw badRequest({
            code: 'NOT_A_SHOT_REF',
            message: 'Music goes under the final cut, not into a shot.',
            asset_id: ref.asset_id,
          });
        }
        const isVoice = refKind === 'voice';
        if (isVoice !== (ref.role === 'voice')) {
          throw badRequest({
            code: 'ROLE_MISMATCH',
            message: 'Voice assets use the voice role; everything else is a picture.',
            asset_id: ref.asset_id,
          });
        }
      }
    }
    const was = tx.select().from(shotRefs).where(eq(shotRefs.shotId, id)).all();
    tx.delete(shotRefs).where(eq(shotRefs.shotId, id)).run();
    if (body.refs.length) {
      tx.insert(shotRefs)
        .values(
          body.refs.map((x, i) => ({
            shotId: id,
            position: i,
            assetId: x.asset_id,
            role: x.role,
            picture:
              x.picture ??
              was.find((w) => w.assetId === x.asset_id)?.picture ??
              looks.get(x.asset_id) ??
              '',
          })),
        )
        .run();
    }
    tx.update(shots)
      .set({ revision: r.revision + 1, updatedAt: now() })
      .where(eq(shots.id, id))
      .run();
    touch(tx as unknown as Db, r.projectId);
  });
  return getShot(db, id);
}
