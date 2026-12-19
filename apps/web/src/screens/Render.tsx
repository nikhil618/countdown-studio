import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import type { RenderSearch } from '../router';
import { QueueView } from './Queue';
import type { Batch, Costs, Job, Pod, Shot } from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import { AddPodForm, STATE } from '../components/pods';
import { Badge, ErrorText, Working, btnLink, btnPrimary, btnQuiet } from '../components/ui';
import { ago, lasts, since, useNow } from '../components/time';

export { lasts } from '../components/time';

type Names = Map<string, Shot>;

function jobName(j: Job, shots: Names) {
  const s = j.shot_id ? shots.get(j.shot_id) : undefined;
  if (j.kind === 'test') return `Test of ${j.workflow_name}`;
  if (j.kind === 'asset_look' || j.kind === 'asset_view') return 'A picture for Build an asset';
  return [j.shot_code ?? 'A shot', s?.title].filter(Boolean).join(', ');
}

/** Render: pods and batches, or the Queue of every job. */
export function RenderScreen() {
  const s = useSearch({ strict: false }) as RenderSearch;
  const counts = useQuery({
    queryKey: ['queue-counts', ''],
    queryFn: () => api.queueCounts(),
    refetchInterval: 3000,
  });
  const queue = s.view === 'queue';
  const tab = (on: boolean) =>
    `inline-flex min-h-11 items-center gap-2 px-3 text-sm font-medium no-underline ${on ? 'text-ink! shadow-[inset_0_-2px_0_var(--color-accent-strong)]' : 'text-muted! hover:text-ink!'}`;
  const waiting = counts.data?.waiting ?? 0;
  return (
    <main className="mx-auto box-border flex w-full max-w-[1560px] flex-col gap-6 px-6 pt-3 pb-10">
      <nav aria-label="Render views" className="flex flex-wrap gap-1 border-b border-line">
        <Link to="/render" className={tab(!queue)} aria-current={!queue ? 'page' : undefined}>
          Pods &amp; batches
        </Link>
        <Link
          to="/render"
          search={{ view: 'queue' }}
          className={tab(queue)}
          aria-current={queue ? 'page' : undefined}
        >
          Queue
          {waiting > 0 && <Badge n={waiting} label="waiting for a pod" />}
        </Link>
      </nav>
      {queue ? (
        <>
          <h1 className="m-0 text-2xl font-medium tracking-tight">Queue</h1>
          <QueueView group={s.group ?? 'waiting'} type={s.type} />
        </>
      ) : (
        <PodsView />
      )}
    </main>
  );
}

function PodsView() {
  const qc = useQueryClient();
  const now = useNow();
  const { projectId: chosen } = useCurrent();
  // Like Projects, fall back to the newest project when none was opened.
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects, enabled: !chosen });
  const projectId = chosen ?? projects.data?.[0]?.id;
  const pods = useQuery({ queryKey: ['pods'], queryFn: api.pods, refetchInterval: 3000 });
  const active = useQuery({
    queryKey: ['jobs', 'active'],
    queryFn: () => api.jobs({ active: 'true' }),
    refetchInterval: 2000,
  });
  const finished = useQuery({
    queryKey: ['jobs', 'finished', projectId],
    queryFn: () => api.jobs({ project_id: projectId, status: 'succeeded', limit: '24' }),
    enabled: !!projectId,
    refetchInterval: 4000,
  });
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
  });
  const batch = useQuery({
    queryKey: ['batch', projectId],
    queryFn: () => api.batches(projectId!),
    enabled: !!projectId,
    refetchInterval: 15_000,
  });
  const current = batch.data?.current ?? null;
  const draft = batch.data?.draft ?? null;
  const costs = useQuery({
    queryKey: ['costs', projectId, current?.id],
    queryFn: () => api.costs(projectId!, current!.id),
    enabled: !!projectId && !!current,
  });
  const shots: Names = new Map((project.data?.shots ?? []).map((s) => [s.id, s]));
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['jobs'] });
    void qc.invalidateQueries({ queryKey: ['pods'] });
  };
  const move = useMutation({
    mutationFn: (v: { id: string; pod: string | null }) => api.moveJob(v.id, v.pod),
    onSuccess: refresh,
  });
  const cancel = useMutation({ mutationFn: api.cancelJob, onSuccess: refresh });
  const refreshBatch = () => {
    refresh();
    void qc.invalidateQueries({ queryKey: ['batch', projectId] });
    void qc.invalidateQueries({ queryKey: ['project', projectId] });
  };
  const stage = useMutation({
    mutationFn: () => api.stage(projectId!),
    onSuccess: (r) => {
      setNews(
        r.skipped.length
          ? `${r.skipped.length} shot${r.skipped.length === 1 ? '' : 's'} left out: ${r.skipped
              .map((p) => `${p.code} (${p.problems[0]?.message ?? 'not ready'})`)
              .join('; ')}`
          : undefined,
      );
      refreshBatch();
    },
  });
  const send = useMutation({
    mutationFn: () => api.sendBatch(projectId!),
    onSuccess: refreshBatch,
  });
  const stopGo = useMutation({
    mutationFn: () =>
      current?.state === 'stopped' ? api.resumeBatch(projectId!) : api.stopBatch(projectId!),
    onSuccess: refreshBatch,
  });
  const unstage = useMutation({
    mutationFn: (jobId: string) => api.unstage(projectId!, jobId),
    onSuccess: refreshBatch,
  });
  const [news, setNews] = useState<string>();
  const [podNews, setPodNews] = useState<string>();

  const podList = pods.data ?? [];
  const jobs = active.data ?? [];
  const queued = jobs.filter((j) => j.status === 'queued').reverse();
  const onPods = jobs.filter((j) => ['uploading', 'running', 'downloading'].includes(j.status));
  const lost = jobs.filter((j) => j.status === 'lost');
  const clips = (finished.data ?? []).filter((j) => j.kind === 'shot_video');
  const free = podList.filter(
    (p) => p.state === 'ready' && !p.down_since && p.active_jobs < p.max_concurrent,
  );

  const started = onPods.filter((j) => j.render_started_at || j.status !== 'running').length;
  const parts = [
    `${started} rendering`,
    `${jobs.length - lost.length - started} waiting`,
    ...(lost.length ? [`${lost.length} need${lost.length === 1 ? 's' : ''} you`] : []),
  ];
  const c = current?.counts;
  const total = c ? c.done + c.failed + c.lost + c.rendering + c.waiting : 0;
  const batchSummary = !current
    ? undefined
    : current.state === 'done'
      ? `All ${total} shot${total === 1 ? '' : 's'} are back${c!.failed ? `, ${c!.failed} failed` : ''}.`
      : current.state === 'stopped'
        ? `Stopped. ${c!.rendering ? `The ${c!.rendering} already rendering will finish; ` : ''}${c!.waiting} wait for Keep going.${c!.lost ? ` ${c!.lost} need${c!.lost === 1 ? 's' : ''} you.` : ''}`
        : [
            `${c!.done} of ${total} shots are back`,
            ...(c!.rendering ? [`${c!.rendering} rendering`] : []),
            ...(c!.waiting ? [`${c!.waiting} waiting`] : []),
            ...(c!.lost ? [`${c!.lost} need${c!.lost === 1 ? 's' : ''} you`] : []),
            ...(c!.failed ? [`${c!.failed} failed`] : []),
          ].join(', ') + '.';
  const summary =
    batchSummary ??
    (podList.length === 0
      ? 'Add a pod to start rendering.'
      : jobs.length === 0
        ? 'Nothing is rendering right now.'
        : parts.join(', ') + '.');

  const controls = {
    move: (id: string, pod: string | null = null) => move.mutate({ id, pod }),
    discard: (id: string) => cancel.mutate(id),
    busy: move.isPending || cancel.isPending,
  };

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h1 className="m-0 text-2xl font-medium tracking-tight">
            {current ? `Batch ${current.number}` : 'Render'}
          </h1>
          <p aria-live="polite" className="m-0 text-[15px] text-[#cfd3e5]">
            {summary}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {current && (current.state === 'running' || current.state === 'stopped') && (
            <button
              type="button"
              className={btnQuiet}
              disabled={stopGo.isPending}
              onClick={() => stopGo.mutate()}
            >
              {current.state === 'stopped' ? 'Keep going' : 'Stop the batch'}
            </button>
          )}
          {projectId && !draft?.counts.staged && (
            <button
              type="button"
              className={btnQuiet}
              disabled={stage.isPending}
              onClick={() => stage.mutate()}
            >
              Stage every shot
            </button>
          )}
        </div>
      </div>
      <ErrorText
        error={
          pods.error ??
          active.error ??
          move.error ??
          cancel.error ??
          stage.error ??
          send.error ??
          stopGo.error ??
          unstage.error
        }
      />

      {draft && draft.counts.staged > 0 && (
        <section
          aria-labelledby="draft-h"
          className="flex flex-col gap-3 rounded-[10px] bg-[#1b1d2c] px-5 py-4.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
              <h2 id="draft-h" className="m-0 text-[15px] font-medium">
                Batch {draft.number} is staged
              </h2>
              <span className="text-[13px] text-muted">
                {draft.counts.staged} shot{draft.counts.staged === 1 ? '' : 's'},{' '}
                {lasts(
                  draft.jobs
                    .filter((j) => j.status === 'staged')
                    .reduce((n, j) => n + (shots.get(j.shot_id ?? '')?.duration_s ?? 0), 0),
                )}{' '}
                of film. Nothing renders until you send it.
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={btnQuiet}
                disabled={stage.isPending}
                onClick={() => stage.mutate()}
              >
                Stage every shot
              </button>
              <button
                type="button"
                className={btnPrimary}
                disabled={send.isPending}
                onClick={() => send.mutate()}
              >
                Send the batch
              </button>
            </div>
          </div>
          <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
            {draft.jobs
              .filter((j) => j.status === 'staged')
              .map((j) => (
                <li
                  key={j.id}
                  className="flex items-center gap-1 rounded-full border border-line py-0.5 pr-0.5 pl-3 text-[13px]"
                >
                  {jobName(j, shots)}
                  <button
                    type="button"
                    aria-label={`Take ${j.shot_code ?? 'this shot'} out of the batch`}
                    className="inline-flex size-9 items-center justify-center rounded-full text-muted hover:bg-white/5"
                    disabled={unstage.isPending}
                    onClick={() => unstage.mutate(j.id)}
                  >
                    <svg aria-hidden="true" width="10" height="10" viewBox="0 0 12 12">
                      <path
                        d="M1.5 1.5l9 9M10.5 1.5l-9 9"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </li>
              ))}
          </ul>
        </section>
      )}
      {news && (
        <p role="status" className="m-0 text-sm text-warn">
          {news}
        </p>
      )}

      <div className="flex flex-wrap gap-x-10 gap-y-7">
        <section
          aria-labelledby="clips-h"
          className="flex min-w-0 flex-[999_1_560px] flex-col gap-3.5"
        >
          <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
            <h2 id="clips-h" className="m-0 text-[15px] font-medium">
              Finished clips
            </h2>
            <span className="text-[13px] text-muted">
              {project.data
                ? `From ${project.data.project.name}. A clip shows here once it’s done and saved to your disk.`
                : 'Open a project to see its clips.'}
            </span>
          </div>
          {clips.length === 0 ? (
            <p className="m-0 text-sm text-muted">No clips are back yet.</p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(280px,100%),1fr))] gap-5">
              {clips.map((j) => (
                <Clip key={j.id} j={j} name={jobName(j, shots)} now={now} />
              ))}
            </div>
          )}
        </section>

        <section aria-labelledby="pods-h" className="flex min-w-0 flex-[1_1_380px] flex-col">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id="pods-h" className="m-0 text-[15px] font-medium">
              Pods
            </h2>
            <Link to="/settings" hash="pods" className="text-[13px]">
              Edit pods
            </Link>
          </div>
          {podList.length === 0 && (
            <p className="m-0 py-4 text-sm text-muted">No pods yet. Add one below.</p>
          )}
          {podList.map((p) => (
            <PodCard
              key={p.id}
              p={p}
              jobs={jobs.filter((j) => j.pod_id === p.id)}
              others={podList.filter((o) => o.id !== p.id && !o.down_since)}
              shots={shots}
              now={now}
              controls={controls}
            />
          ))}
          {lost
            .filter((j) => !j.pod_id)
            .map((j) => (
              <LostJob key={j.id} j={j} name={jobName(j, shots)} controls={controls} />
            ))}
        </section>
      </div>

      <div className="flex flex-wrap gap-x-10 gap-y-7">
        <section
          aria-labelledby="wait-h"
          className="flex min-w-0 flex-[999_1_520px] flex-col gap-3.5"
        >
          <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
            <h2 id="wait-h" className="m-0 text-[15px] font-medium">
              Waiting for a free pod
            </h2>
            <span className="text-[13px] text-muted">
              {queued.length === 0
                ? 'Nothing is waiting.'
                : free.length
                  ? 'A free pod takes the next one in a moment.'
                  : 'Each one goes to the first pod that frees up.'}{' '}
              <Link to="/render" search={{ view: 'queue' }} className="text-accent">
                See every job in the Queue
              </Link>
            </span>
          </div>
          <div className="flex flex-wrap gap-x-3.5 gap-y-4">
            {queued.map((j) => {
              const s = j.shot_id ? shots.get(j.shot_id) : undefined;
              const pin = podList.find((p) => p.id === j.pinned_pod_id);
              return (
                <div key={j.id} className="flex w-[188px] flex-col gap-1.5">
                  <div className="flex aspect-video items-center justify-center rounded border border-dashed border-line text-[13px] text-faint">
                    {s
                      ? `${s.duration_s} s`
                      : j.kind === 'shot_video'
                        ? 'Shot'
                        : j.kind === 'test'
                          ? 'Test'
                          : 'Picture'}
                  </div>
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[13px] leading-snug">
                      {s?.title ?? j.label}
                      <br />
                      <span className="text-faint">
                        {[s && j.shot_code, pin && `only on ${pin.name}`]
                          .filter(Boolean)
                          .join(', ')}
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label={`Take ${j.shot_code ?? 'this job'} out of the queue`}
                      className="inline-flex size-11 flex-none items-center justify-center rounded-lg text-muted hover:bg-white/5"
                      disabled={controls.busy}
                      onClick={() => controls.discard(j.id)}
                    >
                      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12">
                        <path
                          d="M1.5 1.5l9 9M10.5 1.5l-9 9"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  </div>
                  {(j.waiting_reason ?? j.error) && (
                    <p className="m-0 text-[13px] text-warn">{j.waiting_reason ?? j.error}</p>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <section aria-labelledby="add-pod-h" className="min-w-0 flex-[1_1_360px]">
          <h2 id="add-pod-h" className="sr-only">
            Add a pod
          </h2>
          <AddPodForm
            nextN={podList.length + 1}
            onAdded={(p) => {
              setPodNews(`${p.name} was added. Checking that it has your nodes and models.`);
              refresh();
              setTimeout(refresh, 3000);
            }}
          />
          {podNews && (
            <p role="status" className="m-0 mt-3 text-sm text-[#cfd3e5]">
              {podNews}
            </p>
          )}
        </section>
      </div>

      {current && costs.data && <CostTable costs={costs.data} batch={current} shots={shots} />}
    </div>
  );
}

type Controls = {
  move: (id: string, pod?: string | null) => void;
  discard: (id: string) => void;
  busy: boolean;
};

function Clip({ j, name, now }: { j: Job; name: string; now: number }) {
  const out = j.outputs.find((o) => o.mime.startsWith('video/')) ?? j.outputs[0];
  const fresh = j.finished_at && since(j.finished_at, now) < 60;
  const body = (
    <>
      {out?.mime.startsWith('video/') ? (
        <video
          src={`${out.url}#t=0.1`}
          preload="metadata"
          muted
          className={`block aspect-video w-full rounded-lg bg-black object-cover ${fresh ? 'animate-[arrive_0.5s_ease-out]' : ''}`}
          aria-label={`Finished clip, ${name}`}
        />
      ) : (
        <div className="aspect-video w-full rounded-lg bg-surface" />
      )}
      <span className="flex items-baseline justify-between gap-3 text-[15px]">
        <span className="min-w-0 truncate">{name}</span>
        <span className={`flex-none text-[13px] ${fresh ? 'text-accent' : 'text-muted'}`}>
          {fresh
            ? 'Just finished'
            : [j.pod_name, j.gpu_seconds !== null && lasts(j.gpu_seconds)]
                .filter(Boolean)
                .join(', ')}
        </span>
      </span>
    </>
  );
  return j.shot_id ? (
    <Link
      to="/direct/$shotId/takes"
      params={{ shotId: j.shot_id }}
      className="flex min-w-0 flex-col gap-2 text-ink! no-underline"
    >
      {body}
    </Link>
  ) : (
    <div className="flex min-w-0 flex-col gap-2">{body}</div>
  );
}

const STEP: Record<string, string> = {
  uploading: 'Sending pictures to',
  downloading: 'Saving the clip from',
};

function PodCard({
  p,
  jobs,
  others,
  shots,
  now,
  controls,
}: {
  p: Pod;
  jobs: Job[];
  others: Pod[];
  shots: Names;
  now: number;
  controls: Controls;
}) {
  const down = !!p.down_since || p.state !== 'ready';
  const lost = jobs.filter((j) => j.status === 'lost');
  const live = jobs.filter((j) => j.status !== 'lost');
  const rendering = live.filter((j) => j.render_started_at && j.status === 'running');
  // Sent to the pod but waiting behind another render there.
  const next = live.filter((j) => j.status === 'running' && !j.render_started_at);
  const doing = live.filter((j) => !next.includes(j));
  const first = rendering[0];
  let state: string;
  let tone = 'text-[#cfd3e5]';
  if (p.down_since && p.state === 'offline') {
    state = 'Not answering';
    tone = 'text-warn';
  } else if (p.state !== 'ready') {
    [state] = STATE[p.state];
    tone = p.state === 'unknown' ? tone : 'text-warn';
  } else if (first) {
    state = `${lasts(since(first.render_started_at!, now))} so far`;
    tone = 'text-accent';
  } else if (live.length) {
    state = 'Starting';
    tone = 'text-accent';
  } else {
    state = 'Free';
  }
  const missing = (p.checks ?? []).filter((c) => c.missing_nodes.length || c.missing_models.length);
  const meta = [
    p.gpu,
    p.down_since
      ? `not answering for ${ago(p.down_since, now)}`
      : `${p.files_cached} reference${p.files_cached === 1 ? '' : 's'} already on it`,
    p.hourly_rate !== null ? `$${p.hourly_rate.toFixed(2)} an hour` : undefined,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <article className="flex flex-col gap-2.5 border-b border-line py-4.5">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="m-0 text-[17px] font-medium">{p.name}</h3>
        <span className={`text-sm tabular-nums ${tone}`}>{state}</span>
      </div>
      {doing.map((j) => (
        <div key={j.id} className="flex flex-wrap items-center justify-between gap-x-3">
          <p className="m-0 min-w-0 flex-1 text-[15px]">
            {j.status === 'running'
              ? `Rendering ${jobName(j, shots)}`
              : `${STEP[j.status]} the pod for ${jobName(j, shots)}`}
            {j.render_started_at && j !== first && (
              <span className="text-muted"> ({lasts(since(j.render_started_at, now))})</span>
            )}
          </p>
          {others.length > 0 && (
            <button
              type="button"
              className={`${btnLink} min-h-9 px-2 text-[13px]`}
              disabled={controls.busy}
              onClick={() => controls.move(j.id)}
            >
              Move to another pod
            </button>
          )}
        </div>
      ))}
      {next.length > 0 && (
        <p className="m-0 text-sm text-[#cfd3e5]">
          Next on this pod: {next.map((j) => jobName(j, shots)).join('; ')}.
        </p>
      )}
      {rendering.length > 0 && !down && <Working />}
      {lost.map((j) => (
        <LostJob
          key={j.id}
          j={j}
          name={jobName(j, shots)}
          controls={controls}
          inPod
          here={others.length === 0}
        />
      ))}
      {live.length === 0 && lost.length === 0 && (
        <p className="m-0 text-[15px]">
          {p.down_since && p.state === 'offline'
            ? 'Start it again in RunPod, then it rejoins by itself.'
            : p.state === 'auth_failed'
              ? `It refused the password in ${p.password_env}. Fix the value in .env, then restart the studio.`
              : p.state === 'no_password'
                ? `${p.password_env} is not in your .env file yet.`
                : p.state === 'unknown'
                  ? 'Checking that it answers.'
                  : 'Takes the next shot that’s waiting.'}
        </p>
      )}
      {missing.length > 0 && (
        <p className="m-0 text-[13px] text-warn">
          Can’t run {missing.map((c) => c.name).join(', ')}: missing{' '}
          {[...new Set(missing.flatMap((c) => [...c.missing_nodes, ...c.missing_models]))].join(
            ', ',
          )}
          .
        </p>
      )}
      <p className="m-0 text-[13px] text-muted">{meta}</p>
    </article>
  );
}

function LostJob({
  j,
  name,
  controls,
  inPod,
  here,
}: {
  j: Job;
  name: string;
  controls: Controls;
  inPod?: boolean;
  /** No other pod to send it to: render it again on the same one once it answers. */
  here?: boolean;
}) {
  return (
    <div className={`flex flex-col gap-2.5 ${inPod ? '' : 'border-b border-line py-4.5'}`}>
      <p className="m-0 text-[15px]">
        <span className="font-medium">{name}.</span>{' '}
        {j.error ?? 'Its pod went away while rendering it.'}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={btnPrimary}
          disabled={controls.busy}
          onClick={() => controls.move(j.id, here ? j.pod_id : null)}
        >
          {here ? 'Render it again' : 'Render on another pod'}
        </button>
        <button
          type="button"
          className={btnLink}
          disabled={controls.busy}
          onClick={() => controls.discard(j.id)}
        >
          Discard this render
        </button>
      </div>
    </div>
  );
}

const RESULT: Record<string, [string, string]> = {
  succeeded: ['Back', 'text-ink'],
  failed: ['Failed', 'text-warn'],
  lost: ['Lost', 'text-warn'],
  canceled: ['Discarded', 'text-muted'],
  queued: ['Waiting', 'text-muted'],
  uploading: ['On a pod', 'text-accent'],
  running: ['On a pod', 'text-accent'],
  downloading: ['On a pod', 'text-accent'],
};

function CostTable({ costs, batch, shots }: { costs: Costs; batch: Batch; shots: Names }) {
  const dollars = costs.total.dollars !== null;
  const money = (n: number | null) => (n === null ? '' : `$${n.toFixed(2)}`);
  const n = (x: number) => x.toLocaleString('en-US');
  return (
    <section aria-labelledby="cost-h" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
        <h2 id="cost-h" className="m-0 text-[15px] font-medium">
          What Batch {batch.number} has cost so far
        </h2>
        <span className="text-[13px] text-muted">
          GPU time is from sending to saving the clip. Director tokens are each shot’s whole
          history.{dollars ? '' : ' Add an hourly rate to a pod to see dollars.'}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[860px] border-separate border-spacing-0 text-sm tabular-nums [&_td]:border-b [&_td]:border-line [&_td]:py-2.5 [&_td]:pr-4 [&_th]:border-b [&_th]:border-line [&_th]:py-2.5 [&_th]:pr-4 [&_th]:font-normal">
          <thead className="text-[13px] text-muted">
            <tr>
              <th scope="col" className="w-[30%] text-left">
                Shot
              </th>
              <th scope="col" className="text-left">
                Result
              </th>
              <th scope="col" className="text-left">
                Pod
              </th>
              <th scope="col" className="text-left">
                Workflow
              </th>
              <th scope="col" className="text-left">
                Seed
              </th>
              <th scope="col" className="text-right">
                GPU time
              </th>
              {dollars && (
                <th scope="col" className="text-right">
                  Dollars
                </th>
              )}
              <th scope="col" className="text-right">
                Director tokens
              </th>
            </tr>
          </thead>
          <tbody>
            {costs.rows.map((r) => {
              const [label, tone] = RESULT[r.last?.status ?? ''] ?? ['', ''];
              return (
                <tr key={r.shot_id}>
                  <th scope="row" className="text-left">
                    {r.code}, {shots.get(r.shot_id)?.title ?? r.title}
                  </th>
                  <td className={tone}>
                    {label}
                    {r.takes > 1 ? ` (${r.takes} takes)` : ''}
                  </td>
                  <td>{r.last?.pod_name ?? ''}</td>
                  <td>{r.last ? `v${r.last.workflow_version}` : ''}</td>
                  <td>{r.last?.seed ?? ''}</td>
                  <td className="text-right">{r.gpu_seconds ? lasts(r.gpu_seconds) : ''}</td>
                  {dollars && <td className="text-right">{money(r.dollars)}</td>}
                  <td className="text-right">{r.tokens.total ? n(r.tokens.total) : ''}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot className="font-medium">
            <tr>
              <th scope="row" className="border-0! text-left font-medium!">
                Total so far
              </th>
              <td className="border-0!">
                {costs.total.takes} clip{costs.total.takes === 1 ? '' : 's'}
              </td>
              <td className="border-0!" />
              <td className="border-0!" />
              <td className="border-0!" />
              <td className="border-0! text-right">{lasts(costs.total.gpu_seconds)}</td>
              {dollars && <td className="border-0! text-right">{money(costs.total.dollars)}</td>}
              <td className="border-0! text-right">{n(costs.total.tokens.total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
