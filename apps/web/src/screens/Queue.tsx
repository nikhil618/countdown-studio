import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import type { Job, JobGroup, JobType, Pod } from '@studio/shared';
import { api } from '../api';
import { ClipFlag } from '../components/ClipCheck';
import { Chip, ErrorText, btnLink, btnPrimary, btnQuiet } from '../components/ui';
import { ago, lasts, useNow } from '../components/time';
import { JobDetailsPanel } from '../components/JobDetails';
import { Pic } from '../components/Pic';
import { Spinner } from '../components/Spinner';

const GROUPS: [JobGroup, string][] = [
  ['waiting', 'Waiting for a pod'],
  ['held', 'On hold'],
  ['sending', 'Sending'],
  ['done', 'Done'],
  ['failed', 'Failed'],
];

const TYPES: [JobType | undefined, string][] = [
  [undefined, 'All'],
  ['shot', 'Shots'],
  ['character', 'Characters'],
  ['scene', 'Scenes'],
  ['prop', 'Props'],
  ['music', 'Music'],
  ['test', 'Tests'],
];

const TYPE_WORD: Record<JobType, string> = {
  shot: 'Shot',
  character: 'Character',
  scene: 'Scene',
  prop: 'Prop',
  music: 'Music',
  test: 'Test',
  picture: 'Picture',
};

const PAGE = 50;

/** A pod that can take work now: answering, checked or about to be. */
export const podIsUp = (p: Pod) => (p.state === 'ready' || p.state === 'unknown') && !p.down_since;

/** Every job, whatever it makes, by where it is: waiting, sending, done or failed. */
export function QueueView({ group, type }: { group: JobGroup; type?: JobType }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const now = useNow(5000);
  const [limit, setLimit] = useState(PAGE);
  const [openId, setOpenId] = useState<string | null>(null);
  const counts = useQuery({
    queryKey: ['queue-counts', type ?? ''],
    queryFn: () => api.queueCounts(type),
    refetchInterval: 3000,
  });
  const list = useQuery({
    queryKey: ['jobs', 'queue', group, type ?? '', limit],
    queryFn: () => api.jobs({ group, type, limit: String(limit) }),
    refetchInterval: group === 'done' ? 6000 : 2500,
  });
  const pods = useQuery({ queryKey: ['pods'], queryFn: api.pods, refetchInterval: 5000 });
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const projectName = new Map((projects.data ?? []).map((p) => [p.id, p.name]));
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['jobs'] });
    void qc.invalidateQueries({ queryKey: ['queue-counts'] });
  };
  const cancel = useMutation({ mutationFn: api.cancelJob, onSuccess: refresh });
  const again = useMutation({ mutationFn: (id: string) => api.redoJob(id), onSuccess: refresh });
  const move = useMutation({
    mutationFn: (id: string) => api.moveJob(id, null),
    onSuccess: refresh,
  });
  const hold = useMutation({ mutationFn: api.holdJob, onSuccess: refresh });
  // One that still can't go says why in its row.
  const release = useMutation({ mutationFn: api.releaseJob, onSettled: refresh });
  const busy = [cancel, again, move, hold, release].some((m) => m.isPending);

  const go = (s: { group?: JobGroup; type?: JobType | null }) => {
    setLimit(PAGE);
    const nextType = s.type === null ? undefined : (s.type ?? type);
    void navigate({
      to: '/render',
      search: {
        view: 'queue',
        group: s.group ?? group,
        ...(nextType && { type: nextType }),
      },
    });
  };

  const podList = pods.data ?? [];
  const up = podList.filter(podIsUp);
  const rows = list.data ?? [];
  // The next to go first while waiting or on hold; newest first everywhere else.
  const shown = group === 'waiting' || group === 'held' ? [...rows].reverse() : rows;
  const c = counts.data;

  return (
    <div className="flex flex-col gap-5">
      {pods.isSuccess && up.length === 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] bg-[#1b1d2c] px-5 py-4"
        >
          <p className="m-0 text-[15px]">
            {podList.length === 0 ? 'No pod is added yet.' : 'No pod is answering right now.'}{' '}
            <span className="text-[#cfd3e5]">
              Jobs wait here and go out once a pod passes Check.
            </span>
          </p>
          {podList.length === 0 ? (
            <Link to="/settings" hash="pods" className={btnPrimary}>
              Add a pod
            </Link>
          ) : (
            <Link to="/render" className={btnPrimary}>
              See pods
            </Link>
          )}
        </div>
      )}

      <div className="flex flex-col gap-3">
        <div role="group" aria-label="Where the jobs are" className="flex flex-wrap gap-2">
          {GROUPS.map(([g, l]) => (
            <Chip key={g} on={g === group} onClick={() => go({ group: g })}>
              {l}
              {c && <span className="ml-1.5 text-faint">{c[g]}</span>}
            </Chip>
          ))}
        </div>
        <div role="group" aria-label="What the jobs make" className="flex flex-wrap gap-2">
          {TYPES.map(([t, l]) => (
            <Chip key={l} on={t === type} onClick={() => go({ type: t ?? null })}>
              {l}
            </Chip>
          ))}
        </div>
      </div>

      <ErrorText
        error={list.error ?? [cancel, again, move, hold, release].find((m) => m.error)?.error}
      />

      {list.isPending && <Spinner label="Loading the queue" />}
      {list.isSuccess && shown.length === 0 && (
        <p className="m-0 text-[15px] text-muted">{EMPTY[group]}</p>
      )}

      <ul className="m-0 flex list-none flex-col p-0">
        {shown.map((j) => (
          <li
            key={j.id}
            className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line py-3.5"
          >
            <Thumb j={j} />
            <div className="flex min-w-[220px] flex-[1_1_320px] flex-col gap-1">
              <span className="text-[15px] font-medium">{j.label}</span>
              <span className="text-[13px] text-muted">
                {[
                  TYPE_WORD[j.type],
                  j.project_id && projectName.get(j.project_id),
                  `${j.workflow_name} v${j.workflow_version}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              <Status j={j} now={now} />
            </div>
            <div className="flex flex-wrap gap-2">
              <Actions
                j={j}
                busy={busy}
                cancel={(id) => cancel.mutate(id)}
                again={(id) => again.mutate(id)}
                move={(id) => move.mutate(id)}
                hold={(id) => hold.mutate(id)}
                release={(id) => release.mutate(id)}
              />
              <button
                type="button"
                className={btnLink}
                aria-expanded={openId === j.id}
                aria-label={`${openId === j.id ? 'Hide' : 'See'} what ${j.label} sends`}
                onClick={() => setOpenId(openId === j.id ? null : j.id)}
              >
                {openId === j.id ? 'Hide details' : 'Details'}
              </button>
            </div>
            {openId === j.id && (
              <div className="basis-full">
                <JobDetailsPanel jobId={j.id} />
              </div>
            )}
          </li>
        ))}
      </ul>

      {rows.length >= limit && (
        <button
          type="button"
          className={`${btnQuiet} self-start`}
          onClick={() => setLimit(limit + PAGE)}
        >
          Show more
        </button>
      )}
    </div>
  );
}

const EMPTY: Record<JobGroup, string> = {
  held: 'Nothing is on hold. Views wait here until you approve a look, and shots until their pictures are in the Library and they pass the checks.',
  waiting: 'Nothing is waiting for a pod.',
  sending: 'Nothing is on a pod right now.',
  done: 'Nothing has come back yet.',
  failed: 'Nothing has failed.',
};

function Thumb({ j }: { j: Job }) {
  const out = j.outputs.find((o) => o.mime.startsWith('image/') || o.mime.startsWith('video/'));
  const box = 'block aspect-video w-[120px] flex-none rounded-md object-cover';
  if (out?.mime.startsWith('video/'))
    return (
      <video
        src={`${out.url}#t=0.1`}
        preload="metadata"
        muted
        className={`${box} bg-black`}
        aria-label={`Clip, ${j.label}`}
      />
    );
  if (out) return <Pic src={out.url} alt={j.label} className={`${box} bg-surface`} />;
  return (
    <span
      className={`${box} flex items-center justify-center border border-dashed border-line text-[13px] text-faint`}
    >
      {TYPE_WORD[j.type]}
    </span>
  );
}

/** Jobs that go on hold by themselves or by hand. An asset's views are held by their build. */
const onShot = (j: Job) => j.kind === 'shot_video' || j.kind === 'music';
const byHand = (j: Job) => !!j.held_by_hand;

const STEP: Record<string, string> = {
  uploading: 'Sending its files to',
  running: 'Rendering on',
  downloading: 'Saving what came back from',
};

function Status({ j, now }: { j: Job; now: number }) {
  const line = 'm-0 text-[13px]';
  switch (j.status) {
    case 'held':
      return (
        <p className={`${line} text-muted`}>
          {j.waiting_reason ?? 'On hold until you approve a look.'}{' '}
          {onShot(j) ? (
            !byHand(j) && (
              <span className="text-faint">It joins the queue by itself once it can render.</span>
            )
          ) : (
            <span className="text-faint">It goes to the Queue then, never before.</span>
          )}
        </p>
      );
    case 'queued':
      return (
        <p className={`${line} text-[#cfd3e5]`}>
          {j.waiting_reason ?? 'Waiting for a pod.'}{' '}
          <span className="text-faint">Waiting {ago(j.created_at, now)}.</span>
        </p>
      );
    case 'uploading':
    case 'running':
    case 'downloading':
      return (
        <p className={`${line} text-accent`}>
          {j.status === 'running' && !j.render_started_at
            ? `In line on ${j.pod_name ?? 'a pod'}`
            : `${STEP[j.status]} ${j.pod_name ?? 'a pod'}`}
          {j.started_at && `, ${lasts((now - Date.parse(j.started_at)) / 1000)}`}
          {j.models_switched && j.status === 'running' && (
            <span className="text-faint">. Loading other models first, so this one is slower.</span>
          )}
        </p>
      );
    case 'succeeded':
      return (
        <>
          <p className={`${line} text-muted`}>
            {[
              j.finished_at && `Back ${ago(j.finished_at, now)} ago`,
              j.gpu_seconds !== null && `${lasts(j.gpu_seconds)} on ${j.pod_name ?? 'a pod'}`,
              j.models_switched && 'loaded its models first',
              j.cost !== null && `$${j.cost.toFixed(2)}`,
            ]
              .filter(Boolean)
              .join(', ')}
          </p>
          <ClipFlag job={j} />
        </>
      );
    case 'lost':
      return (
        <p className={`${line} text-warn`}>
          {j.error ?? 'Its pod went away while rendering it.'} Move it or discard it.
        </p>
      );
    default:
      return <p className={`${line} text-warn`}>{j.error ?? 'It failed.'}</p>;
  }
}

function Actions({
  j,
  busy,
  cancel,
  again,
  move,
  hold,
  release,
}: {
  j: Job;
  busy: boolean;
  cancel: (id: string) => void;
  again: (id: string) => void;
  move: (id: string) => void;
  hold: (id: string) => void;
  release: (id: string) => void;
}) {
  const open =
    j.shot_id && (j.status === 'succeeded' || j.status === 'failed') ? (
      <Link to="/direct/$shotId/takes" params={{ shotId: j.shot_id }} className={btnLink}>
        Open takes
      </Link>
    ) : j.shot_id ? (
      <Link to="/direct" search={{ shot: j.shot_id }} className={btnLink}>
        Open in Direct
      </Link>
    ) : j.build_id ? (
      <Link to="/library/build" search={{ build: j.build_id }} className={btnLink}>
        {j.status === 'failed' ? 'Remake in Build an asset' : 'Open the build'}
      </Link>
    ) : null;
  switch (j.status) {
    case 'held':
      return (
        <>
          {onShot(j) && (
            <button
              type="button"
              className={btnQuiet}
              disabled={busy}
              onClick={() => release(j.id)}
              aria-label={`${byHand(j) ? 'Release' : 'Check'} ${j.label}`}
            >
              {byHand(j) ? 'Release it' : 'Check it now'}
            </button>
          )}
          {open}
          <button
            type="button"
            className={btnLink}
            disabled={busy}
            onClick={() => cancel(j.id)}
            aria-label={`Drop ${j.label}`}
          >
            Drop it
          </button>
        </>
      );
    case 'queued':
      return (
        <>
          {onShot(j) && (
            <button
              type="button"
              className={btnLink}
              disabled={busy}
              onClick={() => hold(j.id)}
              aria-label={`Put ${j.label} on hold`}
            >
              Put on hold
            </button>
          )}
          <button
            type="button"
            className={btnLink}
            disabled={busy}
            onClick={() => cancel(j.id)}
            aria-label={`Take ${j.label} out of the queue`}
          >
            Take it out
          </button>
        </>
      );
    case 'uploading':
    case 'running':
    case 'downloading':
      return (
        <button
          type="button"
          className={btnLink}
          disabled={busy}
          onClick={() => cancel(j.id)}
          aria-label={`Stop ${j.label}`}
        >
          Stop it
        </button>
      );
    case 'lost':
      return (
        <>
          <button type="button" className={btnPrimary} disabled={busy} onClick={() => move(j.id)}>
            Render on another pod
          </button>
          <button type="button" className={btnLink} disabled={busy} onClick={() => cancel(j.id)}>
            Discard
          </button>
        </>
      );
    case 'failed':
      return (
        <>
          {(j.kind === 'shot_video' || j.kind === 'test' || j.kind === 'upscale') && (
            <button type="button" className={btnQuiet} disabled={busy} onClick={() => again(j.id)}>
              Try again
            </button>
          )}
          {open}
        </>
      );
    default:
      return open;
  }
}
