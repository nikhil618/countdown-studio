import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import {
  ACTIVE_JOB_STATUSES,
  JOIN_FRAMES,
  PAST_HELD_FRAMES,
  TAIL_FRAMES,
  inMinutes,
  type JobStatus,
  type RenderStep,
  type Shot,
  type ShotRender,
  type ShotSeam,
  type TakeCard,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { jobs, workflows } from '../db/schema.js';
import { isFast } from '../comfy/speed.js';
import { stoppedBatchIds } from './batches.js';
import { endShift, startShift, videoOf } from './film.js';
import { waitingReasons } from './jobmeta.js';
import { comingTake, jobJoins, joinedRun, noTake } from './joins.js';
import { planShot, type JobRow } from './jobs.js';
import { podRow } from './pods.js';
import { getShot, shotDtos } from './shots.js';

type Inputs = Pick<JobRow['inputs'], 'joins' | 'wait'>;

/** What the film leaves out where one take runs into the next, if they were made to join. */
export function joinParts(first: JobRow, second: JobRow, firstFrames: number) {
  const { after } = second.inputs.joins ?? {};
  if (after?.job_id === first.id)
    return { drop: after.drop, skip: JOIN_FRAMES, shift: startShift(after, firstFrames) };
  const { before } = first.inputs.joins ?? {};
  if (before?.job_id === second.id)
    return { drop: JOIN_FRAMES, skip: before.skip, shift: endShift(before, firstFrames) };
  return undefined;
}

const frameUrl = (jobId: string, n: number) => `/api/jobs/${jobId}/frame?n=${n}`;
/** The last frame another shot carries on from. */
const lastKept = (j: JobRow) => -1 - (j.inputs.joins?.before ? PAST_HELD_FRAMES : TAIL_FRAMES);
const firstKept = (j: JobRow) => (j.inputs.joins?.after ? PAST_HELD_FRAMES : 0);

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Everything the shot page shows about a shot's render and the shots beside it. */
export function getShotRender(db: Db, shotId: string): ShotRender {
  const shot = getShot(db, shotId);
  const all = shotDtos(db, shot.project_id);
  const i = all.findIndex((s) => s.id === shotId);
  const [prev, next] = [all[i - 1], all[i + 1]];

  const finished = new Map<string, JobRow[]>();
  /** A shot's takes, oldest first, so take 1 is at 0. */
  const takesOf = (id: string) => {
    let list = finished.get(id);
    if (!list) {
      list = db
        .select()
        .from(jobs)
        .where(and(eq(jobs.shotId, id), eq(jobs.status, 'succeeded')))
        .orderBy(asc(jobs.createdAt))
        .all();
      finished.set(id, list);
    }
    return list;
  };
  const cutOf = (s: Shot) => takesOf(s.id).find((t) => t.id === s.cut_job_id);
  const numberOf = (s: Shot, jobId?: string) =>
    takesOf(s.id).findIndex((t) => t.id === jobId) + 1 || undefined;
  /** take 4, or a take that was deleted since. */
  const named = (s: Shot, jobId?: string) => {
    const n = numberOf(s, jobId);
    return n ? `take ${n}` : 'a take you deleted';
  };
  const card = (s: Shot, t: JobRow | undefined, frame: (t: JobRow) => number): TakeCard | null =>
    t
      ? {
          job_id: t.id,
          number: numberOf(s, t.id)!,
          in_cut: t.id === s.cut_job_id,
          has_data: !!t.takeData,
          picture_url: videoOf(t) ? frameUrl(t.id, frame(t)) : null,
        }
      : null;

  const shotJobs = db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.shotId, shotId),
        inArray(jobs.status, [...ACTIVE_JOB_STATUSES, 'succeeded', 'failed']),
      ),
    )
    .orderBy(desc(jobs.createdAt))
    .all();
  // One lost with its pod isn't under way: it shows as a problem, and the shot can render again.
  const active = shotJobs.filter(
    (j) => j.status !== 'lost' && ACTIVE_JOB_STATUSES.includes(j.status as JobStatus),
  );
  const busyJob = active.find((j) => j.status !== 'queued') ?? active[0];
  const job = busyJob ?? shotJobs[0];

  const mine = cutOf(shot);
  const seam = (side: 'before' | 'after'): ShotSeam | null => {
    const other = side === 'before' ? prev : next;
    if (!other) return null;
    const starts = side === 'before';
    const join = starts ? shot.join : other.join;
    const theirs = !!join && join.kind === (starts ? 'led_into' : 'continues');
    const onto = cutOf(other);
    const base = {
      ...{ shot_id: other.id, code: other.code, title: other.title, theirs },
      take: card(other, onto, starts ? lastKept : firstKept),
      coming: !onto && !!comingTake(db, other.id),
    };
    if (!join)
      return {
        ...base,
        ...{ state: 'cut', fits: null, clip_url: null },
        note: starts
          ? `${shot.code} starts with a cut, a new view.`
          : `${shot.code} ends with a cut to ${other.code}.`,
      };
    const pair = starts ? ([onto, mine] as const) : ([mine, onto] as const);
    const clip_url =
      join.state === 'joined' && pair[0] && pair[1]
        ? `/api/jobs/${pair[0].id}/into/${pair[1].id}`
        : null;
    if (theirs) return { ...base, state: join.state, fits: null, clip_url, note: join.note };

    /** The end of this shot's takes that holds the other's frames. */
    const end = starts ? 'after' : 'before';
    const fit =
      join.state !== 'joined' && onto
        ? takesOf(shot.id).findLast((t) => t.inputs.joins?.[end]?.job_id === onto.id)
        : undefined;
    const fits = fit ? { job_id: fit.id, number: numberOf(shot, fit.id)! } : null;
    const frames = starts
      ? `starts on the last ${JOIN_FRAMES} frames`
      : `ends on the first ${JOIN_FRAMES} frames`;
    const note = () => {
      const theirTake = named(other, onto?.id);
      if (join.state === 'joined')
        return `${starts ? other.code : shot.code} and ${starts ? shot.code : other.code} play as one take.`;
      if (fits)
        return `Take ${fits.number} of ${shot.code} ${frames} of ${other.code}’s ${theirTake}. Put it in the cut and they play as one take.`;
      if (busyJob?.inputs.wait?.[end])
        return `${shot.code} is waiting for the new take of ${other.code}. Then it is rendered so that it ${frames} of it.`;
      if (base.coming)
        return `${other.code} is being rendered. Render ${shot.code} now and it waits for that take, then ${frames} of it.`;
      if (!onto) return `${noTake(db, other.id, other.code)} ${shot.code} is made from it.`;
      if (busyJob?.inputs.joins?.[end]?.job_id === onto.id)
        return `${shot.code} is being rendered so that it ${frames} of ${other.code}’s ${theirTake}.`;
      if (join.state === 'waiting')
        return `Open ${other.code}, render it and put a take in the cut.`;
      if (join.state === 'ready')
        return `Render ${shot.code} and it ${frames} of ${other.code}’s ${theirTake}, with no cut.${onto.takeData ? '' : ` That take saved no data, so they are read from its video, which can look a little softer.`}`;
      const was = mine?.inputs.joins?.[end];
      if (!was)
        return `${shot.code}’s ${named(shot, mine?.id)} in the cut was made for a cut. Render ${shot.code} again to join it to ${other.code}.`;
      const back = numberOf(other, was.job_id);
      return `${other.code}’s take in the cut is now ${theirTake}, but ${shot.code}’s ${named(shot, mine?.id)} was made from ${named(other, was.job_id)}. Render ${shot.code} again to join them${back ? `, or put take ${back} of ${other.code} back in the cut` : ''}.`;
    };
    return { ...base, state: join.state, fits, clip_url, note: note() };
  };
  const [before, after] = [seam('before'), seam('after')];

  /** Names the frames a render holds, from the takes it was sent with. */
  const from = (sent: Inputs | undefined, side: 'after' | 'before', s?: Shot) => {
    const { joins, wait } = sent ?? {};
    if (!s || (!joins?.[side] && !wait?.[side])) return undefined;
    const which = joins?.[side] ? named(s, joins[side].job_id) : 'the take being made';
    return `the ${side === 'after' ? 'last' : 'first'} ${JOIN_FRAMES} frames of ${s.code}, ${which}`;
  };
  const plan = (): ShotRender['plan'] => {
    let sent:
      | {
          width: number;
          height: number;
          frames?: number | null;
          joins?: Inputs['joins'];
          wait?: Inputs['wait'];
          guide?: { filename: string };
        }
      | undefined;
    let workflow: string | null = null;
    if (busyJob) {
      const w = db.select().from(workflows).where(eq(workflows.id, busyJob.workflowId)).get();
      workflow = w ? `${w.name}, v${w.version}` : null;
      sent = { ...busyJob, ...busyJob.inputs };
    } else {
      try {
        const p = planShot(db, shotId, {});
        workflow = `${p.workflow.name}, v${p.workflow.version}`;
        sent = { ...p.values, joins: p.joins, wait: p.wait, guide: p.guide };
      } catch {
        // The checks and the notes on the joins say what is missing.
      }
    }
    const side = (s: 'after' | 'before', other: Shot | undefined, x: ShotSeam | null) => {
      const held = from(sent, s, other);
      if (held) return `On ${held}`;
      if (!sent && x && x.state !== 'cut' && !x.theirs) {
        const [end, t] = [s === 'after' ? 'last' : 'first', x.take];
        return t
          ? `On the ${end} ${JOIN_FRAMES} frames of ${x.code}, take ${t.number}`
          : `On ${x.code}, once it has a take in the cut`;
      }
      if (!x) return s === 'after' ? 'The film starts here' : 'The film ends here';
      return x.theirs ? `Free. ${x.code} is made to fit it` : 'With a cut';
    };
    const look = sent?.joins?.look;
    const whose = look && all.find((s) => s.id === look.shot_id);
    const fit = [
      (sent?.joins?.after ?? sent?.wait?.after) && prev,
      (sent?.joins?.before ?? sent?.wait?.before) && next,
    ].filter((s) => !!s);
    return {
      starts: side('after', prev, before),
      ends: side('before', next, after),
      size: sent
        ? `${sent.width} by ${sent.height}${sent.frames ? `, ${sent.frames} frames` : ''}.${fit.length ? ` It matches ${fit.map((s) => s.code).join(' and ')}, as a join needs.` : ''}`
        : null,
      look: look
        ? `Held to ${whose ? `${whose.code}, ${named(whose, look.job_id)}` : 'an earlier take'}`
        : null,
      guide: sent?.guide
        ? `Follows blockout ${/(\d+)\.mp4$/.exec(sent.guide.filename)?.[1] ?? ''}`.trim()
        : null,
      workflow,
      seed: busyJob?.seed ?? null,
    };
  };

  const start = busyJob
    ? busyJob.inputs.joins?.after?.job_id
    : before && !before.theirs && before.state !== 'cut' && before.take
      ? before.take.job_id
      : undefined;
  const startTake = prev && takesOf(prev.id).find((t) => t.id === start);

  const newest = takesOf(shotId).at(-1);
  // In film order: a shot can be made after the one that follows it.
  const { todo } = joinedRun(db, shot);
  const run = all.filter((s) => todo.some((t) => t.id === s.id));
  return {
    shot_id: shotId,
    take: card(shot, mine ?? newest, (t) => Math.floor((t.frames ?? 48) / 2)),
    before,
    after,
    run: run.length > 1 ? run.map((s) => s.code) : null,
    handoff:
      prev && startTake
        ? {
            picture_url: frameUrl(startTake.id, lastKept(startTake)),
            ...{ code: prev.code, number: numberOf(prev, startTake.id)! },
          }
        : null,
    plan: plan(),
    job: job
      ? {
          id: job.id,
          busy: !!busyJob,
          steps: stepsOf(db, job, {
            start: from(job.inputs, 'after', prev),
            end: from(job.inputs, 'before', next),
            codes: { after: prev?.code, before: next?.code },
          }),
          render_started_at: job.status === 'running' ? (job.renderStartedAt ?? null) : null,
          estimate: estimate(db, job),
        }
      : null,
  };
}

/**
 * How long a render should take, from up to five finished ones of the same workflow, each scaled
 * by its size and length. Runs that first loaded other models are slower, and the faster attention
 * more than halves the time, so like goes with like.
 */
function estimate(db: Db, j: JobRow) {
  const work = (r: JobRow) => r.width * r.height * (r.frames ?? 1);
  const past = db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.workflowId, j.workflowId),
        eq(jobs.kind, 'shot_video'),
        eq(jobs.status, 'succeeded'),
        lt(jobs.createdAt, j.createdAt),
      ),
    )
    .orderBy(desc(jobs.createdAt))
    .limit(30)
    .all()
    .filter((r) => r.renderStartedAt && r.finishedAt && r.frames);
  const fast = (r: JobRow) => (r.sentGraph ? isFast(r.sentGraph) : !!r.inputs.fast);
  const like = past.filter((r) => r.modelsSwitched === j.modelsSwitched && fast(r) === fast(j));
  const used = (like.length ? like : past).slice(0, 5);
  if (!used.length) return null;
  const pace = used
    .map((r) => (Date.parse(r.finishedAt!) - Date.parse(r.renderStartedAt!)) / 1000 / work(r))
    .sort((a, b) => a - b);
  const mid =
    (pace[Math.floor((pace.length - 1) / 2)]! + pace[Math.ceil((pace.length - 1) / 2)]!) / 2;
  return { seconds: Math.max(1, Math.round(mid * work(j))), renders: used.length };
}

const AT: Partial<Record<JobStatus, number>> = {
  queued: 0,
  uploading: 1,
  running: 2,
  lost: 2,
  downloading: 3,
  succeeded: 4,
};

/** A render's five steps, with what each one did, is doing or will do. */
function stepsOf(
  db: Db,
  j: JobRow,
  held: { start?: string; end?: string; codes: { after?: string; before?: string } },
): RenderStep[] {
  const pod = j.podId ? podRow(db, j.podId).name : 'the pod';
  const status = j.status as JobStatus;
  const failed = status === 'failed' || status === 'lost';
  const at = failed ? (j.renderStartedAt ? 2 : j.startedAt ? 1 : 0) : AT[status]!;
  const est = estimate(db, j);
  const about =
    est && `About ${inMinutes(est.seconds)}, from the last ${plural(est.renders, 'render')}.`;

  const waiting = () => {
    if (status !== 'queued') return j.podId ? `${pod} took it.` : '';
    const stopped = stoppedBatchIds(db);
    const ahead = db
      .select({ batchId: jobs.batchId })
      .from(jobs)
      .where(and(eq(jobs.status, 'queued'), lt(jobs.createdAt, j.createdAt)))
      .all()
      .filter((r) => !r.batchId || !stopped.has(r.batchId)).length;
    const why = waitingReasons(db, [j]).get(j.id) ?? 'Waiting for a pod.';
    return ahead && !j.inputs.wait ? `${why} ${plural(ahead, 'job')} queued before it.` : why;
  };
  const { pictures, audios, part } = j.inputs;
  const joins = jobJoins(j);
  const files = [
    pictures.length ? plural(pictures.length, 'picture') : '',
    audios.length ? plural(audios.length, 'voice') : '',
    ...(part ? ['the take it changes'] : [held.start ?? '', held.end ?? '']),
    j.inputs.guide ? 'the blockout' : '',
  ].filter(Boolean);
  const list = files.length > 1 ? `${files.slice(0, -1).join(', ')} and ${files.at(-1)}` : files[0];
  const sending = list ? `${list[0]!.toUpperCase()}${list.slice(1)}.` : 'Only the prompt.';

  const rendering = () => {
    if (status === 'running' && !j.renderStartedAt) {
      const ahead = db
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.podId, j.podId!),
            eq(jobs.status, 'running'),
            lt(jobs.createdAt, j.createdAt),
          ),
        )
        .all().length;
      return ahead ? `${plural(ahead, 'job')} ahead of it on ${pod}.` : `${pod} is about to start.`;
    }
    if (at > 2) {
      if (!j.finishedAt || !j.renderStartedAt) return 'Done.';
      const seconds = (Date.parse(j.finishedAt) - Date.parse(j.renderStartedAt)) / 1000;
      return `Took ${inMinutes(seconds)}.`;
    }
    return about ?? 'No earlier render of this workflow to time it by.';
  };

  const saving =
    status === 'succeeded'
      ? j.takeData
        ? 'On your disk, with its last frames for the next shot.'
        : 'On your disk. The pod saved no data with it, so a shot joined to it is made from the video.'
      : 'To your disk, with its last frames for the next shot.';

  const checked = status === 'succeeded' ? j.clipCheck : null;
  let jumps = false;
  const checking = () => {
    if (!joins?.after && !joins?.before) return 'No join to check.';
    const sides = (['after', 'before'] as const).filter((k) => joins[k]);
    const said = sides
      .map((k) => {
        const [here, there] = k === 'after' ? ['first', 'last'] : ['last', 'first'];
        const other = held.codes[k] ?? 'the other shot';
        const ok = checked?.joins?.[k];
        if (!checked)
          return `That the ${here} ${JOIN_FRAMES} frames are ${other}’s ${there} ${JOIN_FRAMES}.`;
        if (ok === undefined || ok === null)
          return `Couldn’t compare it with ${other}’s take. Play the join to see.`;
        if (ok) return `The ${here} ${JOIN_FRAMES} frames are ${other}’s ${there} ${JOIN_FRAMES}.`;
        jumps = true;
        return `The ${here} ${JOIN_FRAMES} frames don’t match ${other}’s ${there} ${JOIN_FRAMES}, so the join can jump. Play it before you keep this take.`;
      })
      .join(' ');
    // The shared frames can match while H3 cuts away straight after them.
    const cuts = checked?.cuts ?? [];
    if (!cuts.length) return said;
    jumps = true;
    const at = cuts.map((c) => `${c.toFixed(1)} s`).join(' and ');
    return `${said} But the picture cuts to another view at ${at}, so it doesn’t play as one take. Check that the prompt keeps to the view it starts on, then render again.`;
  };
  const check = checking();

  return [
    { name: 'Waiting for a pod', detail: waiting() },
    { name: `Sending to ${pod}`, detail: sending },
    { name: `Rendering on ${pod}`, detail: rendering() },
    { name: 'Saving the take', detail: saving },
    { name: 'Checking the join', detail: check },
  ].map((s, i): RenderStep => {
    if (failed && i === at)
      return { ...s, detail: j.error ?? 'It stopped here.', state: 'problem' };
    if (i < at) return { ...s, state: 'done' };
    if (i > at) return { ...s, state: 'todo' };
    if (i < 4) return { ...s, state: 'now' };
    return { ...s, state: !checked ? 'now' : jumps ? 'problem' : 'done' };
  });
}
