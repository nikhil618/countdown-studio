import { and, asc, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { assets, assetVersions, blobs, projectAssets } from '../db/schema.js';
import { nameIn } from './shots.js';

/** The place pictures in a project, at the version it uses, with what each one shows. */
export function projectPlaces(db: Db, projectId: string) {
  return db
    .select({
      asset_id: assets.id,
      library_name: assets.name,
      names: projectAssets.names,
      version: assetVersions.version,
      sha256: assetVersions.sha256,
      mime: blobs.mime,
      shows: assetVersions.shows,
    })
    .from(projectAssets)
    .innerJoin(assets, eq(assets.id, projectAssets.assetId))
    .innerJoin(
      assetVersions,
      and(
        eq(assetVersions.assetId, projectAssets.assetId),
        eq(assetVersions.version, projectAssets.version),
      ),
    )
    .innerJoin(blobs, eq(blobs.sha256, assetVersions.sha256))
    .where(and(eq(projectAssets.projectId, projectId), eq(assets.kind, 'scene')))
    .orderBy(asc(assets.name))
    .all()
    .map(({ library_name, names, ...p }) => ({
      ...p,
      name: nameIn({ names }, { name: library_name }),
    }));
}

export function savePlaceShows(db: Db, assetId: string, version: number, shows: string) {
  db.update(assetVersions)
    .set({ shows })
    .where(and(eq(assetVersions.assetId, assetId), eq(assetVersions.version, version)))
    .run();
}
