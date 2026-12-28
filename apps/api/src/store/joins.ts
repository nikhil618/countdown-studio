import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  FILM_FPS,
  JOIN_FRAMES,
  PAST_HELD_FRAMES,
  TAIL_FRAMES,
  type JobJoins,
  type JobStatus,
  type SetJoinBody,
  type Shot,
  type ShotJoin,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  jobs,
  shots,
  type EndTake,
  type HeldTake,
  type SavedJoin,
  type StartTake,
  type TakeRef,
} from '../db/schema.js';
import { badRequest, notFound } from '../lib/http.js';
import { getShot, shotDtos } from './shots.js';

type JobRow = typeof jobs.$inferSelect;
type Takes = NonNullable<JobRow['inputs']['joins']>;

export const jobJoins = (j: Pick<JobRow, 'inputs'>): JobJoins | null => {
  const { joins: t, wait } = j.inputs;
  const at = (x?: TakeRef) => (x ? { job_id: x.job_id, shot_id: x.shot_id } : null);
  return t || wait
    ? {
        after: at(t?.after ?? wait?.after),
        before: at(t?.before ?? wait?.before),
        look: at(t?.look),
      }
    : null;
};

/** Why a shot can't be made from the one beside it yet, and what to press. */
export function noTake(db: Db, shotId: string, code: string): string {
  const finished = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.shotId, shotId), eq(jobs.status, 'succeeded')))
    .get();
  return finished
    ? `No approved take for ${code}. It has a finished one: open ${code} and press Use in the cut.`
    : `No approved take for ${code}. Render ${code}, then press Use in the cut there.`;
}

/** The shot whose take comes first, and the one rendered onto it. */
const sides = <T>(kind: SavedJoin['kind'], prev: T, shot: T) =>
  kind === 'continues' ? { first: prev, second: shot } : { first: shot, second: prev };

type Row = Pick<typeof shots.$inferSelect, 'id' | 'cutJobId' | 'join'>;

/** Every live join of a project's shots, given in order, by the later shot's id. */
export function shotJoins(db: Db, rows: Row[], codes: Map<string, string>) {
  const out = new Map<string, ShotJoin>();
  const live = rows.flatMap((r, i) =>
    r.join && r.join.prev === rows[i - 1]?.id ? [{ r, prev: rows[i - 1]!, join: r.join }] : [],
  );
  if (!live.length) return out;
  const ids = live.flatMap((x) => [x.r.cutJobId, x.prev.cutJobId]).filter((x): x is string => !!x);
  const cut = new Map(
    db
      .select({ id: jobs.id, inputs: jobs.inputs })
      .from(jobs)
      .where(inArray(jobs.id, ids))
      .all()
      .map((j) => [j.id, j]),
  );
  for (const { r, prev, join } of live) {
    const { first, second } = sides(join.kind, prev, r);
    const [a, b] = [codes.get(first.id)!, codes.get(second.id)!];
    const onto = first.cutJobId ? cut.get(first.cutJobId) : undefined;
    const made = second.cutJobId ? cut.get(second.cutJobId) : undefined;
    const used = join.kind === 'continues' ? 'after' : 'before';
    const [state, note]: [ShotJoin['state'], string] = !onto
      ? ['waiting', `${noTake(db, first.id, a)} ${b} is made from it.`]
      : made && made.inputs.joins?.[used]?.job_id === onto.id
        ? ['joined', `${codes.get(prev.id)} and ${codes.get(r.id)} play as one take.`]
        : made
          ? [
              'stale',
              `The take of ${b} in the cut wasn’t made from the take of ${a} that is there now. Render ${b} again.`,
            ]
          : [
              'ready',
              join.kind === 'continues'
                ? `Render ${b} and it starts on the last frames of ${a}.`
                : `Render ${b} and it ends on the first frames of ${a}.`,
            ];
    out.set(r.id, { kind: join.kind, prev_shot_id: prev.id, state, note });
  }
  return out;
}

/** The neighbours that the shot at `i` is rendered onto. */
const sidesAt = (all: Shot[], i: number) => ({
  /** The shot it starts on the end of. */
  after: all[i]?.join?.kind === 'continues' ? all[i - 1] : undefined,
  /** The shot it ends on the start of. */
  before: all[i + 1]?.join?.kind === 'led_into' ? all[i + 1] : undefined,
});

/** A shot's neighbours that it plays as one take with, and the ones it is rendered onto. */
export function joinedSides(db: Db, shot: Shot) {
  const all = shotDtos(db, shot.project_id);
  const i = all.findIndex((s) => s.id === shot.id);
  return sidesAt(all.with(i, shot), i);
}

/** Some of a project's shots, each after the ones it is rendered onto. */
export function renderOrder(all: Shot[], ids: string[]): Shot[] {
  const wanted = new Set(ids);
  const out = new Set<Shot>();
  const visit = (s?: Shot) => {
    if (!s || !wanted.has(s.id) || out.has(s)) return;
    const { after, before } = sidesAt(all, all.indexOf(s));
    visit(after);
    visit(before);
    out.add(s);
  };
  for (const id of ids) visit(all.find((s) => s.id === id));
  return [...out];
}

/** Statuses of a job whose take is on its way. A lost one may never come. */
const COMING: JobStatus[] = ['queued', 'uploading', 'running', 'downloading'];

/** A shot's newest render under way. */
export const comingTake = (db: Db, shotId: string) =>
  db
    .select()
    .from(jobs)
    .where(and(eq(jobs.shotId, shotId), inArray(jobs.status, COMING)))
    .orderBy(desc(jobs.createdAt))
    .get();

/**
 * The shots of the unbroken take a shot is in that need a render, in the order to render them:
 * ones with no take in the cut, ones whose take doesn't fit, and every shot made from one of
 * those. `coming` are the ones already on their way.
 */
export function joinedRun(db: Db, shot: Shot) {
  const all = shotDtos(db, shot.project_id);
  const at = all.findIndex((s) => s.id === shot.id);
  let [from, to] = [at, at];
  while (all[from]?.join) from--;
  while (all[to + 1]?.join) to++;
  const run = renderOrder(
    all,
    all.slice(from, to + 1).map((s) => s.id),
  );
  const coming = new Map<string, string>();
  const todo: Shot[] = [];
  for (const s of run) {
    const job = comingTake(db, s.id);
    if (job) {
      coming.set(s.id, job.id);
      continue;
    }
    const i = all.indexOf(s);
    const { after, before } = sidesAt(all, i);
    const remade = [after, before].some((x) => x && (coming.has(x.id) || todo.includes(x)));
    const fits =
      (!after || s.join?.state === 'joined') && (!before || all[i + 1]!.join?.state === 'joined');
    if (!s.cut_job_id || remade || !fits) todo.push(s);
  }
  return { todo, coming };
}

/** Seconds of a shot's next clip that are another take's, at each end. */
export function heldSeconds(db: Db, shot: Shot) {
  const { after, before } = joinedSides(db, shot);
  const s = JOIN_FRAMES / FILM_FPS;
  return { start_s: after ? s : 0, end_s: before ? s : 0 };
}

/** What a take is joined by: its saved data, else its finished video. */
export function heldTake(j: JobRow, shot_id: string): HeldTake | undefined {
  const at = { job_id: j.id, shot_id };
  if (j.takeData) return { ...at, file: j.takeData };
  const v = j.outputs.find((o) => o.mime.startsWith('video/'));
  return v && { ...at, file: { sha256: v.sha256, filename: v.filename, mime: v.mime }, clip: true };
}

/** The first take of a chain: the one that the given take, by way of others, was made from. */
function firstOf(db: Db, take: HeldTake): HeldTake {
  for (let at = take; ;) {
    const j = db.select().from(jobs).where(eq(jobs.id, at.job_id)).get();
    const from = j?.inputs.joins?.after ?? j?.inputs.joins?.before;
    if (!from) return at;
    const { job_id, shot_id, file, clip } = from;
    at = { job_id, shot_id, file, ...(clip && { clip }) };
  }
}

// Its frames at that end can be another take's: join on past those.
const startOn = (j: JobRow, take: HeldTake): StartTake => {
  const held = !!j.inputs.joins?.before;
  return {
    ...take,
    drop: held ? PAST_HELD_FRAMES : TAIL_FRAMES,
    sound: held ? PAST_HELD_FRAMES - JOIN_FRAMES : TAIL_FRAMES,
  };
};
const endOn = (j: JobRow, take: HeldTake): EndTake => ({
  ...take,
  skip: j.inputs.joins?.after ? PAST_HELD_FRAMES : 0,
});
const lookOf = (db: Db, joins: Takes): HeldTake => {
  const { job_id, shot_id, file, clip } = (joins.after ?? joins.before)!;
  return firstOf(db, { job_id, shot_id, file, ...(clip && { clip }) });
};

/**
 * What a waiting job is built onto once a take it waited for is done, or undefined when that take
 * has no video to join onto.
 */
export function joinArrived(db: Db, inputs: JobRow['inputs'], done: JobRow) {
  const { wait = {}, joins: had, ...rest } = inputs;
  const take = heldTake(done, done.shotId ?? '');
  if (!take) return undefined;
  const { look, ...left } = { ...wait };
  const joins: Takes = { ...had };
  if (left.after?.job_id === done.id) {
    joins.after = startOn(done, { ...take, shot_id: left.after.shot_id });
    delete left.after;
  }
  if (left.before?.job_id === done.id) {
    joins.before = endOn(done, { ...take, shot_id: left.before.shot_id });
    delete left.before;
  }
  if (left.after || left.before)
    return { ...rest, joins, wait: { ...left, ...(look && { look }) } };
  if (look) joins.look = lookOf(db, joins);
  return { ...rest, joins };
}

/**
 * The takes a shot's next render is built onto, or why it can't be. A neighbour with no take in
 * the cut is waited for while it renders. `pending` names jobs to wait for whatever is in the
 * cut: the ones sent together with this one, by shot.
 */
export function heldTakes(db: Db, shot: Shot, pending?: Map<string, string>) {
  const { after, before } = joinedSides(db, shot);
  if (!after && !before) return undefined;
  const coming = (s: Shot) => {
    const id = pending?.get(s.id);
    if (id) return db.select().from(jobs).where(eq(jobs.id, id)).get();
    return s.cut_job_id ? undefined : comingTake(db, s.id);
  };
  const onto = (s: Shot) => {
    const j = s.cut_job_id
      ? db.select().from(jobs).where(eq(jobs.id, s.cut_job_id)).get()
      : undefined;
    if (!j)
      throw badRequest({
        code: 'JOIN_NO_TAKE',
        message: `${noTake(db, s.id, s.code)} ${shot.code} is made from it.`,
      });
    const take = heldTake(j, s.id);
    if (!take)
      throw badRequest({
        code: 'JOIN_NO_DATA',
        message: `The take of ${s.code} in the cut has no video to join onto. Render ${s.code} again, then put the new take in the cut.`,
      });
    return { j, take };
  };
  const joins: Takes = {};
  const wait: NonNullable<JobRow['inputs']['wait']> = {};
  let size: { width: number; height: number } | undefined;
  const fit = (s: Shot, j: JobRow) => {
    if (size && (size.width !== j.width || size.height !== j.height))
      throw badRequest({
        code: 'JOIN_SIZE',
        message: `The takes on both sides of ${shot.code} are different sizes. Render ${s.code} at ${size.width}×${size.height}.`,
      });
    size = { width: j.width, height: j.height };
  };
  if (after) {
    const next = coming(after);
    if (next) wait.after = { job_id: next.id, shot_id: after.id };
    const { j, take } = next ? { j: next } : onto(after);
    fit(after, j);
    if (take) joins.after = startOn(j, take);
  }
  if (before) {
    const next = coming(before);
    if (next) wait.before = { job_id: next.id, shot_id: before.id };
    const { j, take } = next ? { j: next } : onto(before);
    fit(before, j);
    if (take) joins.before = endOn(j, take);
  }
  const waits = !!(wait.after || wait.before);
  if (shot.hold_look) {
    if (waits) wait.look = true;
    else joins.look = lookOf(db, joins);
  }
  return {
    ...(Object.keys(joins).length && { joins }),
    ...(waits && { wait }),
    size: size!,
    count: (after ? 1 : 0) + (before ? 1 : 0),
  };
}

const written = (s: Shot) => Object.values(s.prompt_sections ?? {}).some((v) => v.trim());

/** Sets whether a shot starts or ends on the take beside it. No other shot's render changes. */
export function setJoin(db: Db, shotId: string, ends: SetJoinBody): Shot {
  const shot = getShot(db, shotId);
  const all = shotDtos(db, shot.project_id);
  const i = all.findIndex((s) => s.id === shotId);
  /** `later` is the second shot of the pair, whose row keeps the join. */
  const set = (on: boolean, kind: SavedJoin['kind'], other?: Shot, later?: Shot) => {
    const is = later?.join?.kind;
    if (on === (is === kind)) return;
    if (!other || !later)
      throw badRequest({
        code: 'NO_SHOT_BESIDE',
        message: `${shot.code} is the ${kind === 'continues' ? 'first' : 'last'} shot.`,
      });
    // The pair is joined from the other side: that is the other shot's setting.
    if (is && is !== kind) {
      if (!on) return;
      throw badRequest({
        code: 'JOINED_BY_OTHER',
        message: `${other.code} is already set to ${kind === 'continues' ? `end on ${shot.code}` : `carry on from ${shot.code}`}. Change that on ${other.code} first.`,
      });
    }
    const prev = all[all.indexOf(later) - 1]!;
    const join = on ? { prev: prev.id, kind, prompted: !written(shot) } : null;
    db.update(shots).set({ join }).where(eq(shots.id, later.id)).run();
  };
  if (ends.start !== undefined) set(ends.start, 'continues', all[i - 1], all[i]);
  if (ends.hold_look !== undefined)
    db.update(shots).set({ holdLook: ends.hold_look }).where(eq(shots.id, shotId)).run();
  if (ends.end !== undefined) set(ends.end, 'led_into', all[i + 1], all[i + 1]);
  return getShot(db, shotId);
}

/** The joins of a shot whose prompt was written before the join was made, for the checks. */
export function unpromptedJoins(db: Db, shot: Shot): Shot[] {
  const { after, before } = joinedSides(db, shot);
  const join = (id: string) => {
    const r = db.select({ join: shots.join }).from(shots).where(eq(shots.id, id)).get();
    if (!r) throw notFound('Shot');
    return r.join;
  };
  return [
    ...(after && !join(shot.id)?.prompted ? [after] : []),
    ...(before && !join(before.id)?.prompted ? [before] : []),
  ];
}
