import { and, eq, inArray, notInArray, type SQL } from 'drizzle-orm';
import type { JobType } from '@studio/shared';
import type { Db } from '../db/index.js';
import { assetBuilds, batches, jobs, pods, shots, workflows } from '../db/schema.js';
import { VIEW_WORDS_PENDING } from './pictures.js';
import { shotCodes } from './codes.js';
import { nodesMissing, podFitsJob, podFitsWorkflow, podsWithRoom } from './pods.js';

type JobRow = typeof jobs.$inferSelect;
type PodRow = typeof pods.$inferSelect;

/** Which Build an asset session asked for a picture job, and what the picture is. */
export type BuildRef = {
  buildId: string;
  kind: 'character' | 'scene' | 'prop';
  name: string;
  /** The view's name, when the job makes one view (back, side...). */
  view?: string;
};

const PICTURE_JOB_KINDS = ['asset_look', 'asset_view', 'storyboard'];

/** What a build is called: "Kai", or "Kai, Dry clothes" when it adds a picture to Kai. */
export const buildTitle = (b: { name: string; viewName: string | null }) =>
  [b.name.trim(), b.viewName?.trim()].filter(Boolean).join(', ');

/** Every asset picture job, by id, with the build that asked for it. */
export function buildRefs(db: Db): Map<string, BuildRef> {
  const rows = db
    .select({
      id: assetBuilds.id,
      kind: assetBuilds.kind,
      name: assetBuilds.name,
      viewName: assetBuilds.viewName,
      rounds: assetBuilds.rounds,
      look: assetBuilds.look,
      views: assetBuilds.views,
    })
    .from(assetBuilds)
    .all();
  const out = new Map<string, BuildRef>();
  for (const b of rows) {
    const base = { buildId: b.id, kind: b.kind as BuildRef['kind'], name: buildTitle(b) };
    for (const r of b.rounds) for (const id of r.job_ids) out.set(id, base);
    if (b.look) out.set(b.look.job_id, base);
    for (const v of b.views) {
      // One sheet job can make several views; name it after the sheet, not one view.
      const prev = out.get(v.job_id);
      out.set(v.job_id, prev?.view ? { ...base, view: 'views' } : { ...base, view: v.name });
    }
  }
  return out;
}

export function jobType(r: JobRow, ref: BuildRef | undefined): JobType {
  if (r.kind === 'shot_video' || r.kind === 'upscale') return 'shot';
  if (r.kind === 'test') return 'test';
  if (r.kind === 'music') return 'music';
  return ref?.kind ?? 'picture';
}

const KIND_WORD: Record<BuildRef['kind'], string> = {
  character: 'Character',
  scene: 'Scene',
  prop: 'Prop',
};

export function jobLabel(
  r: JobRow,
  o: { ref?: BuildRef; code?: string | null; title?: string; workflow?: string },
): string {
  if (r.kind === 'test') return `Test of ${o.workflow || 'a workflow'}`;
  if (r.kind === 'music') return `Music: ${r.inputs.music?.name || 'a track'}`;
  if (r.kind === 'shot_video') return [o.code ?? 'A shot', o.title].filter(Boolean).join(', ');
  if (r.kind === 'upscale')
    return `Upscale${r.inputs.upscale?.flash ? ' with FlashVSR' : ''}: ${[o.code ?? 'a deleted shot', o.title].filter(Boolean).join(', ')}`;
  if (r.kind === 'storyboard')
    return `Storyboard: ${o.code ?? 'a deleted shot'}, panel ${r.inputs.panel?.number ?? ''}`.trim();
  const ref = o.ref;
  if (!ref) return 'A picture for Build an asset';
  const who = ref.name.trim() || `a new ${ref.kind}`;
  if (ref.view === 'views') return `${KIND_WORD[ref.kind]} views: ${who}`;
  if (ref.view) return `${KIND_WORD[ref.kind]} view: ${who}, ${ref.view}`;
  return `${KIND_WORD[ref.kind]} look: ${who}`;
}

/** Shot titles by id, for labels. */
export function shotTitles(db: Db, ids: string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  return new Map(
    db
      .select({ id: shots.id, title: shots.title })
      .from(shots)
      .where(inArray(shots.id, ids))
      .all()
      .map((s) => [s.id, s.title]),
  );
}

function stateWord(p: PodRow): string {
  if (p.downSince) return 'not answering';
  switch (p.state) {
    case 'offline':
      return 'offline';
    case 'auth_failed':
      return 'its password was refused';
    case 'no_password':
      return 'no password is set';
    default:
      return 'not checked yet';
  }
}

const list = (names: string[]) =>
  names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/**
 * Why each queued or held job is still waiting, in plain words. Other jobs are left out.
 * `refs` saves reading the builds again when the caller has them.
 */
export function waitingReasons(
  db: Db,
  rows: JobRow[],
  refs?: Map<string, BuildRef>,
): Map<string, string> {
  const out = new Map<string, string>();
  const onHold = rows.filter((r) => r.status === 'held');
  if (onHold.length) {
    const known = refs ?? buildRefs(db);
    for (const r of onHold) {
      if (r.inputs.hold) {
        out.set(r.id, r.inputs.hold.reason || 'On hold until it can render.');
        continue;
      }
      if (r.prompt) {
        // A view of an approved place, on hold only while its words are written.
        out.set(r.id, VIEW_WORDS_PENDING);
        continue;
      }
      const name = known.get(r.id)?.name.trim();
      out.set(
        r.id,
        name
          ? `On hold until you approve ${name}'s look.`
          : 'On hold until you approve a look in its build.',
      );
    }
  }
  const queued = rows.filter((r) => r.status === 'queued');
  if (queued.length === 0) return out;
  const allPods = db.select().from(pods).all();
  const withRoom = new Set(podsWithRoom(db).map((p) => p.id));
  const held = new Set(
    db
      .select({ id: batches.id })
      .from(batches)
      .where(eq(batches.state, 'stopped'))
      .all()
      .map((b) => b.id),
  );
  const wfNames = new Map(
    db
      .select({ id: workflows.id, name: workflows.name, version: workflows.version })
      .from(workflows)
      .where(inArray(workflows.id, [...new Set(queued.map((r) => r.workflowId))]))
      .all()
      .map((w) => [w.id, `${w.name} v${w.version}`]),
  );
  const next = new Map(onTheWay(db, queued));
  for (const r of queued) {
    const from = r.inputs.panel?.after;
    if (from) {
      out.set(r.id, `Waiting for panel ${from.number}, which it is drawn from.`);
      continue;
    }
    if (r.inputs.upscale?.wait) {
      out.set(r.id, 'Waiting for the upscale of the take it is joined to, so their frames match.');
      continue;
    }
    const first = !(r.batchId && held.has(r.batchId)) && next.get(r.id);
    if (first) {
      out.set(r.id, first);
      continue;
    }
    out.set(r.id, reason(r, allPods, withRoom, held, wfNames.get(r.workflowId) ?? 'its workflow'));
  }
  return out;
}

/** Which queued jobs wait for another shot's take first, and what to say of it. */
function onTheWay(db: Db, queued: JobRow[]): [string, string][] {
  const waits = queued.flatMap((r) => {
    const { after, before } = r.inputs.wait ?? {};
    const refs = [after, before].filter((x) => !!x);
    return refs.length ? [{ r, refs }] : [];
  });
  if (!waits.length) return [];
  const codes = shotCodes(db, [
    ...new Set(waits.map((w) => w.r.projectId).filter((x): x is string => !!x)),
  ]);
  const status = new Map(
    db
      .select({ id: jobs.id, status: jobs.status })
      .from(jobs)
      .where(
        inArray(
          jobs.id,
          waits.flatMap((w) => w.refs.map((x) => x.job_id)),
        ),
      )
      .all()
      .map((j) => [j.id, j.status]),
  );
  return waits.map(({ r, refs }) => {
    const names = list(refs.map((x) => codes.get(x.shot_id) ?? 'a deleted shot'));
    const lost = refs.find((x) => status.get(x.job_id) === 'lost');
    const staged = refs.find((x) => status.get(x.job_id) === 'staged');
    const onHold = refs.find((x) => status.get(x.job_id) === 'held');
    return [
      r.id,
      `Waiting for ${names}, which it is made from.` +
        (lost ? ' That render was lost with its pod: move or discard it on Render.' : '') +
        (staged ? ' That one is staged: send its batch.' : '') +
        (onHold ? ' That one is on hold: release it.' : ''),
    ];
  });
}

function reason(
  r: JobRow,
  allPods: PodRow[],
  withRoom: Set<string>,
  held: Set<string>,
  wf: string,
): string {
  if (r.batchId && held.has(r.batchId))
    return 'Its batch is stopped. Press Keep going on Pods & batches to send it.';
  if (allPods.length === 0)
    return 'No pod is added yet. It goes out once you add a pod and it passes Check.';
  const pin = r.pinnedPodId ? allPods.find((p) => p.id === r.pinnedPodId) : undefined;
  const allowed = allPods.filter(
    (p) => (!r.pinnedPodId || p.id === r.pinnedPodId) && p.id !== r.avoidPodId,
  );
  if (allowed.length === 0)
    return 'The only pod it may use is the one it just left. Add another pod or move it.';
  const answering = allowed.filter(
    (p) => (p.state === 'ready' || p.state === 'unknown') && !p.downSince,
  );
  if (answering.length === 0) {
    if (pin) return `Waiting for ${pin.name}, the only pod it may use: ${stateWord(pin)}.`;
    return `No pod is answering (${allowed.map((p) => `${p.name}: ${stateWord(p)}`).join('; ')}). It goes out once one is back and passes Check.`;
  }
  const fits = answering.map((p) => ({ p, fit: podFitsJob(p, r) }));
  const good = fits.filter((f) => f.fit === true).map((f) => f.p);
  if (good.length) {
    if (good.some((p) => withRoom.has(p.id))) return 'Going to a pod in a moment.';
    return `Waiting for ${list(good.map((p) => p.name))} to free up.`;
  }
  const unchecked = fits.filter((f) => f.fit === undefined).map((f) => f.p);
  if (unchecked.length)
    return `Waiting for ${list(unchecked.map((p) => p.name))} to pass Check for ${wf}.`;
  if (r.inputs.upscale?.flash || answering.some((p) => podFitsWorkflow(p, r.workflowId)))
    return nodesMissing(answering, r);
  return r.error ?? `No pod has everything ${wf} needs. Add it to a pod, then check the pod again.`;
}

/** A condition matching jobs of one Queue type, or undefined for every type. */
export function typeCondition(db: Db, type: JobType | undefined): SQL | undefined {
  if (!type) return undefined;
  if (type === 'shot') return inArray(jobs.kind, ['shot_video', 'upscale']);
  if (type === 'test') return eq(jobs.kind, 'test');
  if (type === 'music') return eq(jobs.kind, 'music');
  const refs = buildRefs(db);
  if (type === 'picture') {
    const known = [...refs.keys()];
    const asset = inArray(jobs.kind, PICTURE_JOB_KINDS);
    return known.length ? and(asset, notInArray(jobs.id, known)) : asset;
  }
  const ids = [...refs].filter(([, r]) => r.kind === type).map(([id]) => id);
  // No ids: match nothing.
  return ids.length ? inArray(jobs.id, ids) : eq(jobs.id, '');
}
