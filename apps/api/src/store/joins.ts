import { eq, inArray } from 'drizzle-orm';
import {
  JOIN_FRAMES,
  PAST_HELD_FRAMES,
  TAIL_FRAMES,
  type JobJoins,
  type SetJoinBody,
  type Shot,
  type ShotJoin,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { jobs, shots, type EndTake, type SavedJoin, type StartTake } from '../db/schema.js';
import { badRequest, notFound } from '../lib/http.js';
import { getShot, shotDtos } from './shots.js';

type JobRow = typeof jobs.$inferSelect;
type Takes = NonNullable<JobRow['inputs']['joins']>;

export const jobJoins = (j: Pick<JobRow, 'inputs'>): JobJoins | null => {
  const t = j.inputs.joins;
  const at = (x?: StartTake | EndTake) => (x ? { job_id: x.job_id, shot_id: x.shot_id } : null);
  return t ? { after: at(t.after), before: at(t.before) } : null;
};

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
      .select({ id: jobs.id, takeData: jobs.takeData, inputs: jobs.inputs })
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
      ? ['waiting', `Render ${a} and put a take in the cut first. ${b} is made from it.`]
      : made && made.inputs.joins?.[used]?.job_id === onto.id
        ? ['joined', `${codes.get(prev.id)} and ${codes.get(r.id)} play as one take.`]
        : !onto.takeData
          ? [
              'waiting',
              `The take of ${a} in the cut has no saved take data. Render it again with the same seed, then put the new take in the cut.`,
            ]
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

/** A shot's neighbours that it plays as one take with, and the ones it is rendered onto. */
export function joinedSides(db: Db, shot: Shot) {
  const all = shotDtos(db, shot.project_id);
  const i = all.findIndex((s) => s.id === shot.id);
  const next = all[i + 1];
  return {
    /** The shot it starts on the end of. */
    after: shot.join?.kind === 'continues' ? all[i - 1] : undefined,
    /** The shot it ends on the start of. */
    before: next?.join?.kind === 'led_into' ? next : undefined,
  };
}

/** The takes a shot's next render is built onto, or why it can't be. */
export function heldTakes(db: Db, shot: Shot) {
  const { after, before } = joinedSides(db, shot);
  if (!after && !before) return undefined;
  const onto = (s: Shot) => {
    const j = s.cut_job_id
      ? db.select().from(jobs).where(eq(jobs.id, s.cut_job_id)).get()
      : undefined;
    if (!j)
      throw badRequest({
        code: 'JOIN_NO_TAKE',
        message: `${shot.code} is one take with ${s.code}, so it is made from the take of ${s.code} in the cut. Render ${s.code} and put a take in the cut first.`,
      });
    if (!j.takeData)
      throw badRequest({
        code: 'JOIN_NO_DATA',
        message: `The take of ${s.code} in the cut has no saved take data to join onto. Render it again with the same seed, then put the new take in the cut.`,
      });
    return j;
  };
  const joins: Takes = {};
  let size: { width: number; height: number } | undefined;
  const add = (s: Shot, j: JobRow) => {
    if (size && (size.width !== j.width || size.height !== j.height))
      throw badRequest({
        code: 'JOIN_SIZE',
        message: `The takes on both sides of ${shot.code} are different sizes. Render ${s.code} at ${size.width}×${size.height}.`,
      });
    size = { width: j.width, height: j.height };
    return { job_id: j.id, shot_id: s.id, file: j.takeData! };
  };
  if (after) {
    const j = onto(after);
    // Its last frames can be another take's: carry on from before those.
    const held = !!j.inputs.joins?.before;
    joins.after = {
      ...add(after, j),
      drop: held ? PAST_HELD_FRAMES : TAIL_FRAMES,
      sound: held ? PAST_HELD_FRAMES - JOIN_FRAMES : TAIL_FRAMES,
    };
  }
  if (before) {
    const j = onto(before);
    joins.before = { ...add(before, j), skip: j.inputs.joins?.after ? PAST_HELD_FRAMES : 0 };
  }
  return { joins, size: size!, count: (after ? 1 : 0) + (before ? 1 : 0) };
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
