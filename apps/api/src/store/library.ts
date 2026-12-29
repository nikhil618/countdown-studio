import { and, eq, inArray, desc, isNotNull, like, sql } from 'drizzle-orm';
import { FULL_SHEET, LOOK_NAME, MAX_ASSET_PICTURES } from '@studio/shared';
import type {
  Asset,
  AssetDetail,
  AssetKind,
  AssetVersion,
  CombineTagBody,
  EditAssetBody,
  PatchAssetBody,
  UseVersionBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assets,
  assetVersions,
  blobs,
  type AssetPicture,
  projectAssets,
  projects,
  shotRefs,
  shots,
} from '../db/schema.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { shotCodes } from './codes.js';

export type StoredFile = { sha256: string; bytes: number; mime: string; filename: string };

export const fileUrl = (sha256: string) => `/api/files/${sha256}`;

/** Stored pictures, newest first: the ones named, or all of them. */
export const picturesOf = (db: Db, shas?: string[]) =>
  db
    .select()
    .from(blobs)
    .where(and(like(blobs.mime, 'image/%'), shas && inArray(blobs.sha256, shas)))
    .orderBy(desc(blobs.createdAt))
    .all();

type AssetRow = typeof assets.$inferSelect;

function versionDto(
  v: typeof assetVersions.$inferSelect,
  b: typeof blobs.$inferSelect,
): AssetVersion {
  return {
    version: v.version,
    sha256: v.sha256,
    filename: v.filename,
    mime: b.mime,
    bytes: b.bytes,
    url: fileUrl(v.sha256),
    created_at: v.createdAt,
    cover: v.cover,
    exact_words: v.exactWords,
    views: v.views.map(({ name, sha256, words }) => ({
      ...{ name, sha256, url: fileUrl(sha256) },
      ...(words && { words }),
    })),
  };
}

/** Builds full DTOs for a set of assets with a fixed number of queries. */
export function assetDtos(db: Db, rows: AssetRow[]): AssetDetail[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const versions = db
    .select()
    .from(assetVersions)
    .innerJoin(blobs, eq(blobs.sha256, assetVersions.sha256))
    .where(inArray(assetVersions.assetId, ids))
    .orderBy(desc(assetVersions.version))
    .all();
  const pins = db.select().from(projectAssets).where(inArray(projectAssets.assetId, ids)).all();
  const uses = db
    .select({
      assetId: shotRefs.assetId,
      shotId: shots.id,
      projectId: projects.id,
      projectName: projects.name,
      archivedAt: projects.archivedAt,
    })
    .from(shotRefs)
    .innerJoin(shots, eq(shots.id, shotRefs.shotId))
    .innerJoin(projects, eq(projects.id, shots.projectId))
    .where(inArray(shotRefs.assetId, ids))
    .all();
  const voiceIds = rows.flatMap((r) => r.voiceId ?? []);
  const voices = voiceIds.length
    ? db
        .select({ id: assets.id, name: assets.name, sha256: assetVersions.sha256 })
        .from(assets)
        .innerJoin(
          assetVersions,
          and(
            eq(assetVersions.assetId, assets.id),
            eq(assetVersions.version, assets.currentVersion),
          ),
        )
        .where(inArray(assets.id, voiceIds))
        .all()
    : [];
  const codes = shotCodes(db, [...new Set(uses.map((u) => u.projectId))]);

  return rows.map((r) => {
    const vs = versions
      .filter((v) => v.asset_versions.assetId === r.id)
      .map((v) => versionDto(v.asset_versions, v.blobs));
    const latest = vs.find((v) => v.version === r.currentVersion) ?? vs[0]!;
    const voice = voices.find((v) => v.id === r.voiceId);
    const seen = new Set<string>();
    const used_by = uses
      .filter((u) => u.assetId === r.id && !seen.has(u.shotId) && seen.add(u.shotId))
      .map((u) => ({
        project_id: u.projectId,
        project_name: u.projectName,
        shot_id: u.shotId,
        shot_code: codes.get(u.shotId) ?? '',
        archived: !!u.archivedAt,
      }));
    return {
      id: r.id,
      kind: r.kind as AssetKind,
      name: r.name,
      notes: r.notes,
      exact_words: latest.exact_words,
      voice: voice ? { id: voice.id, name: voice.name, url: fileUrl(voice.sha256) } : null,
      tags: r.tags,
      current_version: r.currentVersion,
      latest,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
      projects: pins
        .filter((p) => p.assetId === r.id)
        .map((p) => ({ project_id: p.projectId, version: p.version })),
      used_by,
      versions: vs,
    };
  });
}

export function getAsset(db: Db, id: string, kind?: string): AssetDetail {
  const row = db.select().from(assets).where(eq(assets.id, id)).get();
  if (!row || (kind && row.kind !== kind)) throw notFound('Asset');
  return assetDtos(db, [row])[0]!;
}

export function listAssets(db: Db, opts: { kind?: AssetKind; projectId?: string }): Asset[] {
  const conds = [];
  if (opts.kind) conds.push(eq(assets.kind, opts.kind));
  if (opts.projectId) {
    const pinned = db
      .select({ id: projectAssets.assetId })
      .from(projectAssets)
      .where(eq(projectAssets.projectId, opts.projectId))
      .all()
      .map((p) => p.id);
    if (pinned.length === 0) return [];
    conds.push(inArray(assets.id, pinned));
  }
  const rows = db
    .select()
    .from(assets)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(assets.name)
    .all();
  return assetDtos(db, rows).map(({ versions: _v, ...a }) => a);
}

export function ensureBlob(db: Db, f: StoredFile) {
  db.insert(blobs)
    .values({ sha256: f.sha256, mime: f.mime, bytes: f.bytes, createdAt: now() })
    .onConflictDoNothing()
    .run();
}

/**
 * Registers an uploaded file as a new asset. If an asset of the same kind already has
 * these exact bytes as its current version, that asset is returned instead.
 */
export function importAsset(
  db: Db,
  input: {
    kind: AssetKind;
    name: string;
    notes: string;
    tags?: string[];
    projectId?: string;
    file: StoredFile;
  },
): { asset: AssetDetail; deduplicated: boolean } {
  return db.transaction((tx) => {
    if (
      input.projectId &&
      !tx.select().from(projects).where(eq(projects.id, input.projectId)).get()
    ) {
      throw notFound('Project');
    }
    const existing = tx
      .select({ asset: assets })
      .from(assetVersions)
      .innerJoin(assets, eq(assets.id, assetVersions.assetId))
      .where(and(eq(assetVersions.sha256, input.file.sha256), eq(assets.kind, input.kind)))
      .all()
      .find((r) => {
        const cur = tx
          .select()
          .from(assetVersions)
          .where(
            and(
              eq(assetVersions.assetId, r.asset.id),
              eq(assetVersions.version, r.asset.currentVersion),
            ),
          )
          .get();
        return cur?.sha256 === input.file.sha256;
      });

    let id: string;
    let deduplicated = false;
    if (existing) {
      id = existing.asset.id;
      deduplicated = true;
      // The same file imported again with a tag still gets the tag.
      const add = (input.tags ?? []).filter((t) => !existing.asset.tags.includes(t));
      if (add.length)
        tx.update(assets)
          .set({ tags: [...existing.asset.tags, ...add] })
          .where(eq(assets.id, id))
          .run();
    } else {
      ensureBlob(tx as unknown as Db, input.file);
      id = newId('ast');
      const t = now();
      tx.insert(assets)
        .values({
          id,
          kind: input.kind,
          name: input.name,
          notes: input.notes,
          tags: [...new Set(input.tags ?? [])],
          createdAt: t,
          updatedAt: t,
        })
        .run();
      tx.insert(assetVersions)
        .values({
          assetId: id,
          version: 1,
          sha256: input.file.sha256,
          filename: input.file.filename,
          createdAt: t,
        })
        .run();
    }
    if (input.projectId) {
      const cur = tx.select().from(assets).where(eq(assets.id, id)).get()!;
      tx.insert(projectAssets)
        .values({ projectId: input.projectId, assetId: id, version: cur.currentVersion })
        .onConflictDoNothing()
        .run();
    }
    return { asset: getAsset(tx as unknown as Db, id), deduplicated };
  });
}

type VersionParts = Partial<
  Pick<typeof assetVersions.$inferInsert, 'cover' | 'exactWords' | 'views'>
>;

/**
 * Stores a new version and makes it current. Projects keep their pinned version. Words and other
 * pictures carry over from the version before, unless `parts` has new ones.
 */
export function addVersion(
  db: Db,
  id: string,
  kind: string,
  file: StoredFile,
  parts: VersionParts = {},
) {
  return db.transaction((tx) => {
    const row = tx.select().from(assets).where(eq(assets.id, id)).get();
    if (!row || row.kind !== kind) throw notFound('Asset');
    const cur = tx
      .select()
      .from(assetVersions)
      .where(and(eq(assetVersions.assetId, id), eq(assetVersions.version, row.currentVersion)))
      .get();
    if (cur?.sha256 === file.sha256 && !parts.views)
      return { asset: getAsset(tx as unknown as Db, id), deduplicated: true };
    ensureBlob(tx as unknown as Db, file);
    const last = tx
      .select({ v: assetVersions.version })
      .from(assetVersions)
      .where(eq(assetVersions.assetId, id))
      .orderBy(desc(assetVersions.version))
      .get();
    const version = (last?.v ?? 0) + 1;
    const t = now();
    tx.insert(assetVersions)
      .values({
        assetId: id,
        version,
        sha256: file.sha256,
        filename: file.filename,
        createdAt: t,
        cover: cur?.cover ?? '',
        exactWords: cur?.exactWords ?? '',
        views: cur?.views ?? [],
        // The same picture still shows the same place, and has the same front figure.
        ...(cur?.sha256 === file.sha256 && { shows: cur.shows, frontSha256: cur.frontSha256 }),
        ...parts,
      })
      .run();
    tx.update(assets).set({ currentVersion: version, updatedAt: t }).where(eq(assets.id, id)).run();
    return { asset: getAsset(tx as unknown as Db, id), deduplicated: false };
  });
}

export function patchAsset(db: Db, id: string, kind: string, body: PatchAssetBody): AssetDetail {
  const row = db.select().from(assets).where(eq(assets.id, id)).get();
  if (!row || row.kind !== kind) throw notFound('Asset');
  if (body.voice_id) {
    const v = db.select().from(assets).where(eq(assets.id, body.voice_id)).get();
    if (kind !== 'character' || v?.kind !== 'voice')
      throw badRequest({
        code: 'NOT_A_VOICE',
        message: 'Only a character has a voice, and it has to be a voice from the library.',
      });
  }
  if (body.exact_words !== undefined) setWords(db, id, row.currentVersion, body.exact_words);
  db.update(assets)
    .set({
      ...(body.name !== undefined && { name: body.name }),
      ...(body.notes !== undefined && { notes: body.notes }),
      ...(body.voice_id !== undefined && { voiceId: body.voice_id }),
      ...(body.tags !== undefined && { tags: [...new Set(body.tags)] }),
      updatedAt: now(),
    })
    .where(eq(assets.id, id))
    .run();
  if (body.voice_id) bringVoices(db, [id]);
  return getAsset(db, id);
}

const setWords = (db: Db, id: string, version: number, exactWords: string) =>
  db
    .update(assetVersions)
    .set({ exactWords })
    .where(and(eq(assetVersions.assetId, id), eq(assetVersions.version, version)))
    .run();

const setViews = (db: Db, id: string, version: number, views: AssetPicture[]) =>
  db
    .update(assetVersions)
    .set({ views })
    .where(and(eq(assetVersions.assetId, id), eq(assetVersions.version, version)))
    .run();

/** Shots that use a picture keep using it when it gets another name. */
function followNames(
  db: Db,
  id: string,
  projectIds: string[],
  was: AssetPicture[],
  is: AssetPicture[],
) {
  if (!projectIds.length) return;
  const used = db
    .select({ ref: shotRefs })
    .from(shotRefs)
    .innerJoin(shots, eq(shots.id, shotRefs.shotId))
    .where(and(eq(shotRefs.assetId, id), inArray(shots.projectId, projectIds)))
    .all();
  for (const { ref } of used) {
    if (!ref.picture || is.some((p) => p.name === ref.picture)) continue;
    const sha = was.find((p) => p.name === ref.picture)?.sha256;
    const to = is.find((p) => p.sha256 === sha)?.name;
    if (to)
      db.update(shotRefs)
        .set({ picture: to })
        .where(and(eq(shotRefs.shotId, ref.shotId), eq(shotRefs.position, ref.position)))
        .run();
  }
}

/** Refuses a name one of an asset's pictures has already, or one more picture than fits. */
export function checkViewName(a: AssetDetail, name: string) {
  const taken = [LOOK_NAME, FULL_SHEET, a.latest.cover, ...a.latest.views.map((v) => v.name)];
  if (taken.some((n) => plain(n) === plain(name)))
    throw conflict({
      code: 'VIEW_EXISTS',
      message: `${a.name} already has a picture called ${name}. Give this one another name.`,
    });
  if (a.latest.views.length + 1 >= MAX_ASSET_PICTURES)
    throw conflict({
      code: 'VIEWS_FULL',
      message: `${a.name} has ${MAX_ASSET_PICTURES} pictures, the most it can have. Remove one with Edit first.`,
    });
}

/**
 * Adds a picture to an asset's current version. Nothing it had changes, so it stays the same
 * version, and projects that use that version can use the picture straight away.
 */
export function addPicture(db: Db, id: string, kind: string, picture: AssetPicture): AssetDetail {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const a = getAsset(t, id, kind);
    checkViewName(a, picture.name);
    setViews(t, id, a.current_version, [...ownViews(t, a), picture]);
    tx.update(assets).set({ updatedAt: now() }).where(eq(assets.id, id)).run();
    return getAsset(t, id);
  });
}

/** The other pictures of an asset's current version, as stored. */
const ownViews = (db: Db, a: AssetDetail) =>
  db
    .select({ views: assetVersions.views })
    .from(assetVersions)
    .where(and(eq(assetVersions.assetId, a.id), eq(assetVersions.version, a.current_version)))
    .get()!.views;

/** Pictures made or described for their own sake, which a new look doesn't replace. */
export const addedViews = (db: Db, id: string) =>
  ownViews(db, getAsset(db, id)).filter((v) => v.added || v.words);

/** Brings the voices of these characters into every project that has the character. */
export function bringVoices(db: Db, characterIds: string[]) {
  if (!characterIds.length) return;
  const found = db
    .select({ projectId: projectAssets.projectId, voiceId: assets.voiceId })
    .from(projectAssets)
    .innerJoin(assets, eq(assets.id, projectAssets.assetId))
    .where(and(inArray(assets.id, characterIds), isNotNull(assets.voiceId)))
    .all();
  for (const f of found) {
    const voice = db.select().from(assets).where(eq(assets.id, f.voiceId!)).get()!;
    db.insert(projectAssets)
      .values({ projectId: f.projectId, assetId: voice.id, version: voice.currentVersion })
      .onConflictDoNothing()
      .run();
  }
}

/** Moves the named projects, of those that have the asset, to one of its versions. */
function moveProjects(db: Db, id: string, version: number, projectIds: string[]) {
  if (!projectIds.length) return;
  db.update(projectAssets)
    .set({ version })
    .where(and(eq(projectAssets.assetId, id), inArray(projectAssets.projectId, projectIds)))
    .run();
  db.update(projects).set({ updatedAt: now() }).where(inArray(projects.id, projectIds)).run();
}

/** Saves an asset's pictures and words, as a new version when the pictures changed. */
export function editAsset(db: Db, id: string, kind: string, body: EditAssetBody): AssetDetail {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const row = tx.select().from(assets).where(eq(assets.id, id)).get();
    if (!row || row.kind !== kind) throw notFound('Asset');
    if (row.currentVersion !== body.base_version)
      throw conflict({
        code: 'STALE_VERSION',
        message: `${row.name} was changed since you opened it. Close Edit and open it again.`,
      });
    const cur = tx
      .select()
      .from(assetVersions)
      .where(and(eq(assetVersions.assetId, id), eq(assetVersions.version, row.currentVersion)))
      .get()!;
    // Shots look for the full sheet by its name, however it was typed.
    const pictures = body.pictures.map((p): AssetPicture => {
      // What is known of a picture stays with it, whatever it is called now.
      const old = cur.views.find((v) => v.sha256 === p.sha256);
      const own = (p.words ?? old?.words)?.trim();
      return {
        name: plain(p.name) === plain(FULL_SHEET) ? FULL_SHEET : p.name,
        sha256: p.sha256,
        ...(own && { words: own }),
        ...(old?.sheet && { sheet: true }),
        ...(old?.added && { added: true }),
      };
    });
    if (new Set(pictures.map((p) => plain(p.name))).size < pictures.length)
      throw badRequest({ code: 'SAME_NAME', message: 'Give each picture its own name.' });
    const was = [{ name: cur.cover || LOOK_NAME, sha256: cur.sha256 }, ...cur.views];
    let version = row.currentVersion;
    if (
      JSON.stringify(was.map((p) => [p.name, p.sha256])) !==
      JSON.stringify(pictures.map((p) => [p.name, p.sha256]))
    ) {
      const stored = picturesOf(t, [...new Set(pictures.map((p) => p.sha256))]);
      if (pictures.some((p) => !stored.some((b) => b.sha256 === p.sha256)))
        throw badRequest({
          code: 'FILE_MISSING',
          message: 'One of the pictures is not stored any more. Upload it again.',
        });
      const [cover, ...views] = pictures;
      const blob = stored.find((b) => b.sha256 === cover!.sha256)!;
      version = addVersion(
        t,
        id,
        kind,
        {
          ...blob,
          filename: cur.sha256 === blob.sha256 ? cur.filename : `${row.name}, ${cover!.name}`,
        },
        {
          cover: cover!.name === LOOK_NAME ? '' : cover!.name,
          exactWords: body.exact_words,
          views,
        },
      ).asset.current_version;
    } else {
      setWords(t, id, version, body.exact_words);
      setViews(t, id, version, pictures.slice(1));
    }
    moveProjects(t, id, version, body.project_ids);
    followNames(t, id, body.project_ids, cur.views, pictures);
    tx.update(assets).set({ updatedAt: now() }).where(eq(assets.id, id)).run();
    return getAsset(t, id);
  });
}

const plain = (s: string) => s.trim().toLowerCase();

/** Makes one of an asset's versions the current one again. */
export function useVersion(db: Db, id: string, kind: string, body: UseVersionBody): AssetDetail {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const a = getAsset(t, id, kind);
    if (!a.versions.some((v) => v.version === body.version))
      throw notFound(`Version ${body.version}`);
    tx.update(assets)
      .set({ currentVersion: body.version, updatedAt: now() })
      .where(eq(assets.id, id))
      .run();
    moveProjects(t, id, body.version, body.project_ids);
    return getAsset(t, id);
  });
}

/**
 * Removes an asset, with all its versions, from the library. Refused while a shot uses it, except
 * in archived projects: their shots lose it. Finished takes keep their own copies of the files.
 */
export function deleteAsset(db: Db, id: string, kind: string) {
  const a = getAsset(db, id, kind);
  const live = a.used_by.filter((u) => !u.archived);
  if (live.length > 0) {
    const names = [...new Set(live.map((u) => u.project_name))].join(', ');
    throw conflict({
      code: 'ASSET_IN_USE',
      message: `Shots still use it, so it can’t be removed. Take it off them, or archive the project: ${names}.`,
      used_by: live,
    });
  }
  db.transaction((tx) => {
    const lose = a.used_by.map((u) => u.shot_id);
    if (lose.length) {
      tx.delete(shotRefs).where(eq(shotRefs.assetId, id)).run();
      tx.update(shots)
        .set({ revision: sql`${shots.revision} + 1`, updatedAt: now() })
        .where(inArray(shots.id, lose))
        .run();
    }
    tx.delete(assets).where(eq(assets.id, id)).run();
  });
}

/** Every tag in the library, with how many pictures carry it. */
export function listTags(db: Db): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of db.select({ tags: assets.tags, kind: assets.kind }).from(assets).all()) {
    if (r.kind === 'voice' || r.kind === 'music') continue;
    for (const t of r.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => a.tag.localeCompare(b.tag));
}

/**
 * Combines every picture that carries a tag into one new asset. The main picture becomes
 * version 1 and the others become its views, the way the asset builder saves a character.
 * Projects that had any of the pictures get the new asset; separate imports no shot uses are
 * removed when asked.
 */
export function combineTag(db: Db, body: CombineTagBody) {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const rows = tx
      .select()
      .from(assets)
      .orderBy(assets.createdAt)
      .all()
      .filter((r) => r.kind !== 'voice' && r.kind !== 'music' && r.tags.includes(body.tag));
    if (rows.length < 1)
      throw badRequest({ code: 'TAG_EMPTY', message: `No pictures are tagged ${body.tag}.` });
    if (
      body.project_id &&
      !tx.select().from(projects).where(eq(projects.id, body.project_id)).get()
    )
      throw notFound('Project');
    const main = rows.find((r) => r.id === body.main_id) ?? rows[0]!;
    const current = (id: string) => {
      const r = rows.find((x) => x.id === id)!;
      return tx
        .select()
        .from(assetVersions)
        .where(and(eq(assetVersions.assetId, id), eq(assetVersions.version, r.currentVersion)))
        .get()!;
    };
    const mainV = current(main.id);
    const others = rows.filter((r) => r.id !== main.id);
    const id = newId('ast');
    const at = now();
    tx.insert(assets)
      .values({
        id,
        kind: body.kind,
        name: body.name ?? body.tag.replace(/^./, (c) => c.toUpperCase()),
        notes: rows
          .map((r) => r.notes.trim())
          .filter(Boolean)
          .join('\n\n'),
        tags: [body.tag],
        createdAt: at,
        updatedAt: at,
      })
      .run();
    tx.insert(assetVersions)
      .values({
        assetId: id,
        version: 1,
        sha256: mainV.sha256,
        filename: mainV.filename,
        cover: mainV.cover,
        exactWords: rows.map((r) => current(r.id).exactWords.trim()).find(Boolean) ?? '',
        createdAt: at,
        views: others.map((r) => ({ name: r.name, sha256: current(r.id).sha256 })),
      })
      .run();
    const pinnedIn = new Set(
      tx
        .select({ p: projectAssets.projectId })
        .from(projectAssets)
        .where(
          inArray(
            projectAssets.assetId,
            rows.map((r) => r.id),
          ),
        )
        .all()
        .map((x) => x.p),
    );
    if (body.project_id) pinnedIn.add(body.project_id);
    for (const p of pinnedIn)
      tx.insert(projectAssets).values({ projectId: p, assetId: id, version: 1 }).run();

    let removed = 0;
    const kept: string[] = [];
    if (body.remove_sources) {
      const used = new Set(
        tx
          .select({ a: shotRefs.assetId })
          .from(shotRefs)
          .where(
            inArray(
              shotRefs.assetId,
              rows.map((r) => r.id),
            ),
          )
          .all()
          .map((x) => x.a),
      );
      for (const r of rows) {
        if (used.has(r.id)) {
          kept.push(r.name);
          continue;
        }
        tx.delete(assets).where(eq(assets.id, r.id)).run();
        removed += 1;
      }
    }
    return { asset: getAsset(t, id), combined: rows.length, removed, kept };
  });
}
