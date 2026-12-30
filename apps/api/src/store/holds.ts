import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  HoldShotBody as HoldSchema,
  SIZE_PRESETS,
  assetNamed,
  nameList,
  usualSize,
  type FrameShape,
  type HoldNeed,
  type HoldShotBody,
  type Job,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { assetVersions, assets, jobs, projects, shots } from '../db/schema.js';
import { badRequest, conflict, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import {
  createShotJob,
  finishJob,
  getJob,
  jobRow,
  newSeed,
  preflight,
  refreshShotStatus,
  type JobRow,
} from './jobs.js';
import { sceneLooksOf, setSceneLook } from './looks.js';
import { pinAsset, projectAssetList } from './projects.js';
import { getShot, pickedPicture, setMaterials } from './shots.js';
import { loadWorkflow, shotWorkflowId } from './workflows.js';

/*
 * Shots queued before they can render. Such a render waits as a held job: for pictures and voices
 * that aren't in the library yet, then for the shot to pass the checks. After that it joins the
 * queue by itself. One that a person put on hold only goes when they say so.
 */

type Hold = NonNullable<JobRow['inputs']['hold']>;
type Found = { asset_id: string; version: number; need: HoldNeed };

const errorOf = (e: unknown) => {
  const d = (e as { detail?: { code?: string; message?: string } }).detail;
  if (!d?.code) throw e;
  return d.message ?? d.code;
};

const label = (n: HoldNeed) => (n.picture ? `${n.name}, ${n.picture}` : n.name);

/** Looks up what held shots wait for. The library is read once and shared by all of them. */
function finder(db: Db) {
  const library = db
    .select({ asset: assets, version: assetVersions })
    .from(assets)
    .innerJoin(assetVersions, eq(assetVersions.assetId, assets.id))
    .orderBy(desc(assets.updatedAt))
    .all();
  const mine = new Map<string, ReturnType<typeof projectAssetList>>();
  return (projectId: string, need: HoldNeed): Found | undefined => {
    if (!mine.has(projectId)) mine.set(projectId, projectAssetList(db, projectId));
    const pins = mine.get(projectId)!;
    const has = (id: string, version?: number) =>
      library.find(
        ({ asset: a, version: v }) =>
          a.id === id &&
          a.kind === need.kind &&
          v.version === (version ?? a.currentVersion) &&
          (!need.picture || pickedPicture(a, v, need.picture)),
      );
    const pin = need.asset_id
      ? pins.find((p) => p.asset_id === need.asset_id)
      : assetNamed(
          pins.filter((p) => p.kind === need.kind),
          need.name,
        );
    // The version the project uses, unless only the newest has the picture.
    const id =
      need.asset_id ??
      pin?.asset_id ??
      library.find(
        ({ asset: a }) =>
          a.kind === need.kind && a.name.trim().toLowerCase() === need.name.trim().toLowerCase(),
      )?.asset.id;
    const hit = id && ((pin && has(id, pin.version)) || has(id));
    return hit ? { asset_id: hit.asset.id, version: hit.version.version, need } : undefined;
  };
}

function setHold(db: Db, id: string, hold: Hold) {
  const r = jobRow(db, id);
  if (JSON.stringify(r.inputs.hold) === JSON.stringify(hold)) return;
  db.update(jobs)
    .set({ inputs: { ...r.inputs, hold } })
    .where(eq(jobs.id, id))
    .run();
}

/** Brings what a shot waited for into its project and puts it on the shot, in the order listed. */
function load(db: Db, shotId: string, found: Found[]) {
  const shot = getShot(db, shotId);
  const pins = projectAssetList(db, shot.project_id);
  for (const f of found) {
    const pin = pins.find((p) => p.asset_id === f.asset_id);
    if (pin?.version !== f.version)
      pinAsset(db, shot.project_id, f.asset_id, { version: f.version });
  }
  const looks = sceneLooksOf(db, shot.project_id).get(shot.part) ?? [];
  for (const { asset_id, need } of found)
    if (need.kind === 'character' && need.picture && shot.part)
      if ((looks.find((l) => l.asset_id === asset_id)?.picture ?? null) === null)
        setSceneLook(db, shot.project_id, { part: shot.part, asset_id, picture: need.picture });
  setMaterials(db, shotId, {
    expected_revision: getShot(db, shotId).revision,
    refs: found.map((f) => ({
      asset_id: f.asset_id,
      role: f.need.kind === 'voice' ? 'voice' : 'picture',
      ...(f.need.picture && { picture: f.need.picture }),
    })),
  });
}

/**
 * Moves a held shot on as far as it can: its pictures onto the shot, then into the queue. `force`
 * is a person asking, so it says why not and overrules their own hold.
 */
function advance(db: Db, r: JobRow, find: ReturnType<typeof finder>, force = false): Job | null {
  let hold = r.inputs.hold!;
  const waits = (reason: string) => {
    setHold(db, r.id, { ...hold, reason });
    if (force) throw conflict({ code: 'STILL_ON_HOLD', message: reason });
    return null;
  };
  if (!r.shotId) {
    finishJob(db, r.id, 'canceled');
    return null;
  }
  if (hold.manual && !force) return null;
  if (hold.needs.length) {
    const found = hold.needs.map((n) => find(r.projectId!, n));
    const missing = hold.needs.filter((_, i) => !found[i]).map(label);
    if (missing.length) {
      const rest = missing.length - 4;
      const names = rest > 1 ? [...missing.slice(0, 4), `${rest} more`] : missing;
      return waits(`Waiting for ${nameList(names)} in the Library.`);
    }
    try {
      db.transaction((tx) => load(tx as unknown as Db, r.shotId!, found as Found[]));
    } catch (e) {
      return waits(errorOf(e));
    }
    hold = { ...hold, needs: [] };
    setHold(db, r.id, hold);
  }
  const input = { ...hold.input, seed: r.seed };
  const pf = preflight(db, r.shotId, input);
  if (!pf.ok) {
    const more = pf.problems.length - 1;
    return waits(
      `${pf.problems[0]!.message}${more ? ` ${more} more to fix on its Takes page.` : ''}`,
    );
  }
  // Takes this one off hold too.
  return createShotJob(db, r.shotId, input);
}

const heldShots = (db: Db) =>
  db
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, 'shot_video'), eq(jobs.status, 'held')))
    .all()
    .filter((r) => r.inputs.hold);

/** Queues a shot's next render on hold. Doing it again changes what it waits for. */
export function holdShot(db: Db, shotId: string, input: HoldShotBody): Job {
  const { needs, ...rest } = HoldSchema.parse(input);
  const shot = getShot(db, shotId);
  const workflowId = rest.workflow_id ?? shotWorkflowId(db, shot);
  if (!workflowId)
    throw badRequest({
      code: 'NO_WORKFLOW',
      message: 'Choose a shot video workflow, or set a default in Settings.',
    });
  loadWorkflow(db, workflowId);
  const busy = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.shotId, shotId),
        eq(jobs.kind, 'shot_video'),
        inArray(jobs.status, ['staged', 'queued', 'uploading', 'running', 'downloading']),
      ),
    )
    .get();
  if (busy)
    throw conflict({
      code: 'SHOT_ON_ITS_WAY',
      message: `${shot.code} is already staged, waiting or rendering.`,
    });
  const shape = db.select().from(projects).where(eq(projects.id, shot.project_id)).get()!
    .frameShape as FrameShape;
  const size = rest.size ?? SIZE_PRESETS[shape][usualSize(shape, !!rest.draft)]!;
  const { seed, ...how } = rest;
  const old = heldShots(db).find((r) => r.shotId === shotId);
  const hold: Hold = { needs, input: how, reason: '' };
  const id = old?.id ?? newId('job');
  const set = {
    workflowId,
    seed: seed ?? old?.seed ?? newSeed(),
    width: size.width,
    height: size.height,
    inputs: { pictures: [], audios: [], hold },
  };
  if (old) db.update(jobs).set(set).where(eq(jobs.id, id)).run();
  else
    db.insert(jobs)
      .values({
        id,
        kind: 'shot_video',
        projectId: shot.project_id,
        shotId,
        status: 'held',
        prompt: '',
        outputs: [],
        createdAt: now(),
        ...set,
      })
      .run();
  return advance(db, jobRow(db, id), finder(db)) ?? getJob(db, id);
}

/** Keeps a waiting render from going to a pod until someone lets it go. */
export function holdJob(db: Db, id: string): Job {
  const r = jobRow(db, id);
  if (r.status !== 'queued')
    throw conflict({
      code: 'NOT_WAITING',
      message: 'Only a job that waits for a pod can go on hold.',
    });
  if (r.kind !== 'shot_video' && r.kind !== 'music')
    throw badRequest({
      code: 'CANT_HOLD',
      message: 'Only shots and music can go on hold. Take this one out of the queue instead.',
    });
  const hold: Hold = {
    needs: [],
    input: {},
    manual: true,
    reason: 'On hold until you release it.',
  };
  const done = db
    .update(jobs)
    .set({ status: 'held', inputs: { ...r.inputs, hold } })
    .where(and(eq(jobs.id, id), eq(jobs.status, 'queued')))
    .run();
  if (!done.changes)
    throw conflict({ code: 'NOT_WAITING', message: 'It just went to a pod, so it can’t be held.' });
  if (r.shotId) refreshShotStatus(db, r.shotId);
  return getJob(db, id);
}

/** Sends a held render to the queue now, or says what is still in the way. */
export function releaseJob(db: Db, id: string): Job {
  const r = jobRow(db, id);
  const hold = r.inputs.hold;
  if (r.status !== 'held' || !hold)
    throw conflict({
      code: 'NOT_ON_HOLD',
      message:
        r.status === 'held'
          ? 'It is on hold until you approve a look in its build.'
          : 'It is not on hold.',
    });
  if (hold.manual) {
    const { hold: _, ...inputs } = r.inputs;
    db.update(jobs).set({ status: 'queued', inputs }).where(eq(jobs.id, id)).run();
    if (r.shotId) refreshShotStatus(db, r.shotId);
    return getJob(db, id);
  }
  return advance(db, r, finder(db), true) ?? getJob(db, id);
}

/**
 * Looks after the shots on hold. What they wait for is looked up for all of them; the full checks
 * are slow in a long film, so only a few shots get those each time, the longest unchecked first.
 */
export class HoldKeeper {
  private checked = new Map<string, number>();
  private turn = 0;

  constructor(
    private db: Db,
    private perRound = 3,
  ) {}

  round() {
    const list = heldShots(this.db).filter((r) => !r.inputs.hold!.manual);
    if (!list.length) return;
    const place = new Map(
      this.db
        .select({ id: shots.id, position: shots.position })
        .from(shots)
        .where(inArray(shots.projectId, [...new Set(list.map((r) => r.projectId!))]))
        .all()
        .map((s) => [s.id, s.position]),
    );
    const find = finder(this.db);
    const at = (r: JobRow) => this.checked.get(r.id) ?? 0;
    const ready: JobRow[] = [];
    for (const r of list) {
      if (r.shotId && r.inputs.hold!.needs.some((n) => !find(r.projectId!, n)))
        advance(this.db, r, find);
      else ready.push(r);
    }
    ready.sort(
      (a, b) =>
        at(a) - at(b) || (place.get(a.shotId ?? '') ?? 0) - (place.get(b.shotId ?? '') ?? 0),
    );
    this.turn++;
    for (const r of ready.slice(0, this.perRound)) {
      this.checked.set(r.id, this.turn);
      advance(this.db, r, find);
    }
  }
}
