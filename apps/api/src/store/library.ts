import { and, eq, inArray, desc, like } from 'drizzle-orm';
import type {
  Asset,
  AssetDetail,
  AssetKind,
  AssetVersion,
  CombineTagBody,
  PatchAssetBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assets,
  assetVersions,
  blobs,
  projectAssets,
  projects,
  shotRefs,
  shots,
  storyboards,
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
    views: v.views.map((x) => ({ name: x.name, url: fileUrl(x.sha256) })),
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
    })
    .from(shotRefs)
    .innerJoin(shots, eq(shots.id, shotRefs.shotId))
    .innerJoin(projects, eq(projects.id, shots.projectId))
    .where(inArray(shotRefs.assetId, ids))
    .all();
  // A storyboard is used by the shot that follows it.
  for (const b of db
    .select({
      ...{ assetId: storyboards.assetId, id: storyboards.id, shotId: shots.id },
      ...{ projectId: projects.id, projectName: projects.name, follows: shots.storyboard },
    })
    .from(storyboards)
    .innerJoin(shots, eq(shots.id, storyboards.shotId))
    .innerJoin(projects, eq(projects.id, shots.projectId))
    .where(inArray(storyboards.assetId, ids))
    .all())
    if (b.follows?.id === b.id) uses.push({ ...b, assetId: b.assetId! });
  const codes = shotCodes(db, [...new Set(uses.map((u) => u.projectId))]);

  return rows.map((r) => {
    const vs = versions
      .filter((v) => v.asset_versions.assetId === r.id)
      .map((v) => versionDto(v.asset_versions, v.blobs));
    const latest = vs.find((v) => v.version === r.currentVersion) ?? vs[0]!;
    const seen = new Set<string>();
    const used_by = uses
      .filter((u) => u.assetId === r.id && !seen.has(u.shotId) && seen.add(u.shotId))
      .map((u) => ({
        project_id: u.projectId,
        project_name: u.projectName,
        shot_id: u.shotId,
        shot_code: codes.get(u.shotId) ?? '',
      }));
    return {
      id: r.id,
      kind: r.kind as AssetKind,
      name: r.name,
      notes: r.notes,
      exact_words: r.exactWords,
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

/** Stores a new version and makes it current. Projects keep their pinned version. */
export function addVersion(
  db: Db,
  id: string,
  kind: string,
  file: StoredFile,
  views: { name: string; sha256: string }[] = [],
) {
  return db.transaction((tx) => {
    const row = tx.select().from(assets).where(eq(assets.id, id)).get();
    if (!row || row.kind !== kind) throw notFound('Asset');
    const cur = tx
      .select()
      .from(assetVersions)
      .where(and(eq(assetVersions.assetId, id), eq(assetVersions.version, row.currentVersion)))
      .get();
    if (cur?.sha256 === file.sha256)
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
        ...{ assetId: id, version, sha256: file.sha256, filename: file.filename },
        ...{ createdAt: t, views },
      })
      .run();
    tx.update(assets).set({ currentVersion: version, updatedAt: t }).where(eq(assets.id, id)).run();
    return { asset: getAsset(tx as unknown as Db, id), deduplicated: false };
  });
}

export function patchAsset(db: Db, id: string, kind: string, body: PatchAssetBody): AssetDetail {
  const row = db.select().from(assets).where(eq(assets.id, id)).get();
  if (!row || row.kind !== kind) throw notFound('Asset');
  db.update(assets)
    .set({
      ...(body.name !== undefined && { name: body.name }),
      ...(body.notes !== undefined && { notes: body.notes }),
      ...(body.exact_words !== undefined && { exactWords: body.exact_words }),
      ...(body.tags !== undefined && { tags: [...new Set(body.tags)] }),
      updatedAt: now(),
    })
    .where(eq(assets.id, id))
    .run();
  return getAsset(db, id);
}

/** Removes an asset from the library. Refused while any shot uses it. */
export function deleteAsset(db: Db, id: string, kind: string) {
  const a = getAsset(db, id, kind);
  if (a.used_by.length > 0) {
    throw conflict({
      code: 'ASSET_IN_USE',
      message: 'Shots still use it, so it can’t be removed.',
      used_by: a.used_by,
    });
  }
  db.transaction((tx) => {
    // A storyboard goes with its panels, or it would come back as one still to merge.
    tx.delete(storyboards).where(eq(storyboards.assetId, id)).run();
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
      .filter(
        (r) => !['voice', 'music', 'storyboard'].includes(r.kind) && r.tags.includes(body.tag),
      );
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
        exactWords: rows.map((r) => r.exactWords.trim()).find(Boolean) ?? '',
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
