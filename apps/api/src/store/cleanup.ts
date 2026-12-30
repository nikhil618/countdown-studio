import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Cleanup, CleanupBody, CleanupResult } from '@studio/shared';
import type { Db } from '../db/index.js';
import { assetBuilds, blobs as blobTable, jobs, shots, storyboards } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import { buildBusy } from '../llm/builder.js';
import { deleteTakes } from './jobs.js';

/**
 * A file nothing names may be about to be used: an attachment not sent yet, or an output still
 * being saved. It has to have been left alone this long to count as left over.
 */
const SETTLED_MS = 6 * 3_600_000;
/** Tables that name files without needing them: the list of files, and what pods have copies of. */
const NOT_USES = ['blobs', 'pod_files'];

type Found = { takes: Map<string, string[]>; pictures: string[]; takeIds: string[] };

/** Picture jobs a clean up may delete. */
const PICTURES = ['asset_look', 'asset_view', 'storyboard'];

/** Shot takes, build pictures and storyboard panels that were made before `before` and not chosen. */
function unchosen(db: Db, before: string): Found {
  const all = db
    .select({
      id: jobs.id,
      kind: jobs.kind,
      status: jobs.status,
      shotId: jobs.shotId,
      inputs: jobs.inputs,
      createdAt: jobs.createdAt,
      finishedAt: jobs.finishedAt,
    })
    .from(jobs)
    .orderBy(jobs.createdAt)
    .all();
  const done = all.filter((j) => j.status === 'succeeded');
  const old = (j: (typeof all)[number]) => (j.finishedAt ?? j.createdAt) < before;

  const cut = new Set(
    db
      .select({ id: shots.cutJobId })
      .from(shots)
      .where(isNotNull(shots.cutJobId))
      .all()
      .map((s) => s.id!),
  );
  const isTake = (j: (typeof all)[number]) => j.kind === 'shot_video' && !!j.shotId;
  const byShot = new Map<string, typeof done>();
  for (const j of done.filter(isTake)) byShot.set(j.shotId!, [...(byShot.get(j.shotId!) ?? []), j]);
  const drop = new Set<string>();
  for (const takes of byShot.values()) {
    const keep = takes.find((t) => cut.has(t.id)) ?? takes.at(-1)!;
    for (const t of takes) if (t !== keep && old(t)) drop.add(t.id);
  }
  // A take that one being kept or rendered was made onto stays, and so does the one before that.
  for (let changed = true; changed;) {
    changed = false;
    for (const j of all) {
      if (drop.has(j.id)) continue;
      const { joins, wait, part } = j.inputs;
      for (const t of [joins?.after, joins?.before, joins?.look, wait?.after, wait?.before, part])
        if (t && drop.delete(t.job_id)) changed = true;
    }
  }

  // Options stay while a build is still open. Once it is saved, only its look and views count.
  const inBuild = new Set<string>();
  for (const b of db.select().from(assetBuilds).all()) {
    if (b.look) inBuild.add(b.look.job_id);
    for (const v of b.views) inBuild.add(v.job_id);
    if (!b.savedAssetId || buildBusy(b.id))
      for (const id of b.rounds.flatMap((r) => r.job_ids)) inBuild.add(id);
  }
  // A storyboard keeps every take until its panels are merged, then the ones it was merged from.
  for (const b of db.select().from(storyboards).all())
    for (const id of b.sheet?.panels.map((p) => p.job_id) ?? b.panels.flatMap((p) => p.job_ids))
      inBuild.add(id);
  const pictures = done
    .filter((j) => PICTURES.includes(j.kind) && !inBuild.has(j.id) && old(j))
    .map((j) => j.id);
  const takes = new Map(
    [...byShot].map(([shot, list]) => [shot, list.map((t) => t.id).filter((id) => drop.has(id))]),
  );
  return { takes, pictures, takeIds: [...drop] };
}

/**
 * Every stored file each part of the database names. It reads all tables whole, so something new
 * that keeps a file can't be missed here and lose it.
 */
function uses(db: Db, found: Found) {
  const takes = new Set(found.takeIds);
  const pictures = new Set(found.pictures);
  const out = { kept: new Set<string>(), takes: new Set<string>(), pictures: new Set<string>() };
  const tables = db.$client
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  for (const { name } of tables) {
    if (NOT_USES.includes(name)) continue;
    // A finished export has its own file, and never reads its clips again.
    const only = name === 'exports' ? " WHERE status IN ('queued', 'running')" : '';
    for (const row of db.$client.prepare(`SELECT * FROM "${name}"${only}`).iterate()) {
      const r = row as Record<string, unknown>;
      const id = name === 'jobs' ? (r.id as string) : '';
      const take = takes.has(id) || (name === 'jobs' && takes.has(r.upscale_of as string));
      const to = take ? out.takes : pictures.has(id) ? out.pictures : out.kept;
      for (const v of Object.values(r))
        if (typeof v === 'string')
          for (const [sha] of v.matchAll(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g)) to.add(sha);
    }
  }
  return out;
}

function plan(db: Db, blobs: BlobStore, days: number, now = Date.now()) {
  const found = unchosen(db, new Date(now - days * 86_400_000).toISOString());
  const used = uses(db, found);
  const files = { takes: new Map<string, number>(), pictures: new Map(), leftovers: new Map() };
  let total = 0;
  for (const f of blobs.list()) {
    total += f.bytes;
    if (used.kept.has(f.sha256)) continue;
    const inTakes = used.takes.has(f.sha256);
    const inPictures = used.pictures.has(f.sha256);
    if (inTakes) files.takes.set(f.sha256, f.bytes);
    else if (inPictures) files.pictures.set(f.sha256, f.bytes);
    else if (now - f.at > SETTLED_MS) files.leftovers.set(f.sha256, f.bytes);
  }
  return { found, files, total };
}

const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

export function getCleanup(db: Db, blobs: BlobStore, days: number): Cleanup {
  const { found, files, total } = plan(db, blobs, days);
  return {
    total_bytes: total,
    takes: { count: found.takeIds.length, bytes: sum(files.takes) },
    pictures: { count: found.pictures.length, bytes: sum(files.pictures) },
    leftovers: { count: files.leftovers.size, bytes: sum(files.leftovers) },
  };
}

/**
 * Deletes the piles asked for, and their files, for good. It never waits for anything between
 * looking and deleting, so nothing can start using a file in the meantime.
 */
export function cleanUp(
  db: Db,
  blobs: BlobStore,
  cacheDir: string,
  { older_than_days, piles }: CleanupBody,
): CleanupResult {
  const { found, files } = plan(db, blobs, older_than_days);
  const out: CleanupResult = { takes: 0, pictures: 0, files: 0, freed_bytes: 0 };
  db.transaction((tx) => {
    const t = tx as unknown as Db;
    if (piles.includes('takes')) {
      for (const [shot, ids] of found.takes) if (ids.length) deleteTakes(t, shot, ids);
      out.takes = found.takeIds.length;
    }
    if (piles.includes('pictures') && found.pictures.length) {
      const gone = new Set(found.pictures);
      for (const b of tx
        .select()
        .from(assetBuilds)
        .where(isNotNull(assetBuilds.savedAssetId))
        .all())
        if (b.rounds.some((r) => r.job_ids.some((id) => gone.has(id))))
          tx.update(assetBuilds)
            .set({
              rounds: b.rounds.map((r) => ({
                ...r,
                job_ids: r.job_ids.filter((id) => !gone.has(id)),
              })),
            })
            .where(eq(assetBuilds.id, b.id))
            .run();
      for (const id of gone)
        tx.delete(jobs)
          .where(and(eq(jobs.id, id), inArray(jobs.kind, PICTURES)))
          .run();
      out.pictures = gone.size;
    }
  });
  // What the rows still name after that decides which files go, not what they named before.
  const used = uses(db, { takes: new Map(), pictures: [], takeIds: [] }).kept;
  const removed = new Set<string>();
  for (const pile of piles)
    for (const [sha, bytes] of files[pile] as Map<string, number>) {
      if (used.has(sha) || !removeFile(blobs.pathOf(sha))) continue;
      removed.add(sha);
      out.files += 1;
      out.freed_bytes += bytes;
    }
  for (const sha of removed) db.delete(blobTable).where(eq(blobTable.sha256, sha)).run();
  dropCopies(cacheDir, removed);
  return out;
}

/** False when the file is held open by something, so a later clean up can try again. */
function removeFile(file: string) {
  try {
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Small pictures and frames made from the files that went. They are named after them. */
function dropCopies(dir: string, removed: Set<string>) {
  for (const sub of ['.', 'previews']) {
    let names: string[];
    try {
      names = readdirSync(path.join(dir, sub));
    } catch {
      continue; // Not made yet.
    }
    for (const n of names)
      if ((n.match(/[0-9a-f]{64}/g) ?? []).some((sha) => removed.has(sha))) {
        const file = path.join(dir, sub, n);
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) removeFile(file);
      }
  }
}
