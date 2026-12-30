import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  ON_POD_STATUSES,
  assetNamed,
  type AssetKind,
  type CreateProjectBody,
  type PatchProjectBody,
  type Project,
  type ProjectAsset,
  type ProjectDetail,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assets,
  assetVersions,
  jobs,
  problems,
  projectAssets,
  projects,
  shotRefs,
  shots,
} from '../db/schema.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { stoppedBatchIds } from './batches.js';
import { sceneCardsOf } from './cards.js';
import { sceneLooksOf } from './looks.js';
import { partsOf } from './codes.js';
import { bringVoices, fileUrl } from './library.js';
import { nameIn, otherPictures, shotDtos } from './shots.js';

type ProjectRow = typeof projects.$inferSelect;

function projectDtos(db: Db, rows: ProjectRow[]): Project[] {
  const ids = rows.map((r) => r.id);
  const counts = ids.length
    ? db
        .select({
          projectId: shots.projectId,
          total: sql<number>`count(*)`,
          rendered: sql<number>`sum(case when ${shots.status} = 'succeeded' then 1 else 0 end)`,
        })
        .from(shots)
        .where(inArray(shots.projectId, ids))
        .groupBy(shots.projectId)
        .all()
    : [];
  return rows.map((r) => {
    const c = counts.find((x) => x.projectId === r.id);
    return {
      id: r.id,
      name: r.name,
      story: r.story,
      direction: r.direction,
      frame_shape: r.frameShape as Project['frame_shape'],
      pattern: r.pattern,
      revision: r.revision,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
      archived_at: r.archivedAt,
      counts: { shots: c?.total ?? 0, rendered: c?.rendered ?? 0 },
    };
  });
}

function row(db: Db, id: string): ProjectRow {
  const r = db.select().from(projects).where(eq(projects.id, id)).get();
  if (!r) throw notFound('Project');
  return r;
}

export function listProjects(db: Db): Project[] {
  return projectDtos(
    db,
    db
      .select()
      .from(projects)
      .orderBy(sql`${projects.updatedAt} desc`)
      .all(),
  );
}

export function projectAssetList(db: Db, projectId: string): ProjectAsset[] {
  return db
    .select({ pin: projectAssets, asset: assets, version: assetVersions })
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
    .orderBy(asc(assets.name))
    .all()
    .map((r) => ({
      asset_id: r.asset.id,
      kind: r.asset.kind as AssetKind,
      name: nameIn(r.pin, r.asset),
      also: [...new Set([...r.pin.names, r.asset.name])].filter(
        (n) => n !== nameIn(r.pin, r.asset),
      ),
      version: r.pin.version,
      latest_version: r.asset.currentVersion,
      url: fileUrl(r.version.sha256),
      voice_id: r.asset.voiceId,
      views: otherPictures(r.asset, r.version).map((v) => ({
        name: v.name,
        url: fileUrl(v.sha256),
      })),
    }));
}

export function getProject(db: Db, id: string): ProjectDetail {
  const project = projectDtos(db, [row(db, id)])[0]!;
  const list = shotDtos(db, id);
  const cards = sceneCardsOf(db, id);
  const looks = sceneLooksOf(db, id);
  const parts = partsOf(list).map((p) => ({
    ...p,
    card: cards.get(p.title) ?? null,
    looks: looks.get(p.title) ?? [],
  }));
  return { project, parts, shots: list, assets: projectAssetList(db, id) };
}

export function createProject(
  db: Db,
  body: CreateProjectBody & { asset_ids: string[] },
): ProjectDetail {
  const id = newId('prj');
  db.transaction((tx) => {
    const t = now();
    tx.insert(projects)
      .values({
        id,
        name: body.name,
        story: body.story ?? '',
        direction: body.direction ?? '',
        frameShape: body.frame_shape ?? '16:9',
        pattern: body.pattern ?? 'cuts',
        createdAt: t,
        updatedAt: t,
      })
      .run();
    const ids = [...new Set(body.asset_ids)];
    if (ids.length) {
      const found = tx.select().from(assets).where(inArray(assets.id, ids)).all();
      if (found.length !== ids.length)
        throw badRequest('Some assets were not found in the library');
      tx.insert(projectAssets)
        .values(found.map((a) => ({ projectId: id, assetId: a.id, version: a.currentVersion })))
        .run();
      bringVoices(tx as unknown as Db, ids);
    }
  });
  return getProject(db, id);
}

export function patchProject(db: Db, id: string, body: PatchProjectBody): ProjectDetail {
  const cur = row(db, id);
  if (cur.revision !== body.expected_revision) {
    throw conflict({
      code: 'STALE_REVISION',
      message: 'The project changed since you loaded it.',
      revision: cur.revision,
    });
  }
  db.update(projects)
    .set({
      ...(body.name !== undefined && { name: body.name }),
      ...(body.story !== undefined && { story: body.story }),
      ...(body.direction !== undefined && { direction: body.direction }),
      ...(body.frame_shape !== undefined && { frameShape: body.frame_shape }),
      ...(body.pattern !== undefined && { pattern: body.pattern }),
      revision: cur.revision + 1,
      updatedAt: now(),
    })
    .where(eq(projects.id, id))
    .run();
  return getProject(db, id);
}

/**
 * Puts a project away, or brings it back. Nothing in it is deleted, but it no longer keeps library
 * assets from being removed. Refused while its renders are on a pod or about to go to one.
 */
export function archiveProject(db: Db, id: string, archived: boolean): ProjectDetail {
  const cur = row(db, id);
  if (archived === !!cur.archivedAt) return getProject(db, id);
  if (archived) {
    const stopped = stoppedBatchIds(db);
    const going = db
      .select({ id: jobs.id, status: jobs.status, batchId: jobs.batchId })
      .from(jobs)
      .where(and(eq(jobs.projectId, id), inArray(jobs.status, ['queued', ...ON_POD_STATUSES])))
      .all()
      .filter((j) => j.status !== 'queued' || !j.batchId || !stopped.has(j.batchId));
    if (going.length)
      throw conflict({
        code: 'PROJECT_RENDERING',
        message: `${going.length} render${going.length === 1 ? ' is' : 's are'} still waiting or on a pod. Let ${going.length === 1 ? 'it' : 'them'} finish or stop ${going.length === 1 ? 'it' : 'them'}, then archive.`,
        job_ids: going.map((j) => j.id),
      });
  }
  const t = now();
  db.update(projects)
    .set({ archivedAt: archived ? t : null, updatedAt: t })
    .where(eq(projects.id, id))
    .run();
  return getProject(db, id);
}

/**
 * Deletes a project with its shots, renders, batches, chat and problems. Library assets stay.
 * The person must type the project's name to confirm. Refused while a render is on a pod.
 */
export function deleteProject(db: Db, id: string, confirmation: string) {
  const cur = row(db, id);
  if (confirmation.trim() !== cur.name) throw badRequest('Type the project’s name to confirm');
  const onPod = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.projectId, id), inArray(jobs.status, ON_POD_STATUSES)))
    .all();
  if (onPod.length) {
    throw conflict({
      code: 'PROJECT_RENDERING',
      message: `${onPod.length} render${onPod.length === 1 ? ' is' : 's are'} still on a pod. Stop the batch and wait for ${onPod.length === 1 ? 'it' : 'them'} to finish, then delete.`,
      job_ids: onPod.map((j) => j.id),
    });
  }
  db.transaction((tx) => {
    tx.delete(problems).where(eq(problems.projectId, id)).run();
    tx.delete(projects).where(eq(projects.id, id)).run();
  });
}

/**
 * Brings an asset into a project, or switches the version it pins. Defaults to the latest.
 * With a name, the project calls it that. One already in the project then keeps its version, and
 * if shots use it, its old name stays the main one so their prompts still match.
 */
export function pinAsset(
  db: Db,
  projectId: string,
  assetId: string,
  { version, name }: { version?: number; name?: string } = {},
): ProjectAsset[] {
  row(db, projectId);
  const a = db.select().from(assets).where(eq(assets.id, assetId)).get();
  if (!a) throw notFound('Asset');
  const pin = db
    .select()
    .from(projectAssets)
    .where(and(eq(projectAssets.projectId, projectId), eq(projectAssets.assetId, assetId)))
    .get();
  const v = version ?? (name && pin ? pin.version : a.currentVersion);
  const exists = db
    .select()
    .from(assetVersions)
    .where(and(eq(assetVersions.assetId, assetId), eq(assetVersions.version, v)))
    .get();
  if (!exists) throw notFound(`Version ${v}`);
  let names = pin?.names ?? [];
  if (name) {
    const taken = assetNamed(
      projectAssetList(db, projectId).filter((x) => x.asset_id !== assetId),
      name,
    );
    if (taken)
      throw conflict({
        code: 'NAME_TAKEN',
        message: `This project already has ${name}. Take that one out first to use another picture for it.`,
      });
    const old = names.length ? names : pin ? [a.name] : [];
    const rest = old.filter((n) => n.toLowerCase() !== name.toLowerCase());
    names = usedIn(db, projectId, assetId).length ? [...rest, name] : [name, ...rest];
  }
  db.insert(projectAssets)
    .values({ projectId, assetId, version: v, names })
    .onConflictDoUpdate({
      target: [projectAssets.projectId, projectAssets.assetId],
      set: { version: v, names },
    })
    .run();
  if (!pin) bringVoices(db, [assetId]);
  touch(db, projectId);
  return projectAssetList(db, projectId);
}

/** The project's shots that use an asset. */
const usedIn = (db: Db, projectId: string, assetId: string) =>
  db
    .select({ id: shots.id })
    .from(shotRefs)
    .innerJoin(shots, eq(shots.id, shotRefs.shotId))
    .where(and(eq(shotRefs.assetId, assetId), eq(shots.projectId, projectId)))
    .all();

/** Takes an asset out of a project. Refused while the project's shots use it. */
export function unpinAsset(db: Db, projectId: string, assetId: string): ProjectAsset[] {
  row(db, projectId);
  const used = usedIn(db, projectId, assetId);
  if (used.length) {
    throw conflict({
      code: 'ASSET_IN_USE',
      message: 'Shots in this project still use it.',
      shot_ids: [...new Set(used.map((u) => u.id))],
    });
  }
  db.delete(projectAssets)
    .where(and(eq(projectAssets.projectId, projectId), eq(projectAssets.assetId, assetId)))
    .run();
  touch(db, projectId);
  return projectAssetList(db, projectId);
}

export function touch(db: Db, projectId: string) {
  db.update(projects).set({ updatedAt: now() }).where(eq(projects.id, projectId)).run();
}
