import type { CSSProperties, ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { SetJoinBody, Shot, ShotRender, ShotSeam, TakeCard } from '@studio/shared';
import { api } from '../api';
import { JoinMark } from './JoinMark';
import { ErrorText, btnLink } from './ui';
import { Pic } from './Pic';

export const SEAM_LABEL = {
  cut: 'Cut',
  joined: 'One take',
  ready: 'To render',
  waiting: 'Waiting',
  stale: 'Out of date',
};
const TONE = {
  cut: 'text-muted',
  joined: 'text-accent',
  ready: 'text-accent',
  waiting: 'text-warn',
  stale: 'text-warn',
};

/** Runs along the bottom of a picture while its shot renders. */
export function Sweep() {
  return (
    <div className="absolute inset-x-0 bottom-0 h-[3px] overflow-hidden bg-surface">
      <div className="h-full w-[30%] animate-[sweep_1.8s_ease-in-out_infinite] bg-accent motion-reduce:w-full motion-reduce:animate-none" />
    </div>
  );
}

const frame = 'relative aspect-video w-full overflow-hidden rounded-md bg-[#262837]';

/**
 * The open shot between its neighbours, with how it meets each one. Only the open shot's own
 * start and end can be set here; what a neighbour does with its ends is shown, and changed there.
 */
export function ShotSeams({
  shot,
  view,
  onPick,
}: {
  shot: Shot;
  view: ShotRender;
  onPick: (id: string) => void;
}) {
  const qc = useQueryClient();
  const refresh = () => {
    for (const k of [
      ['project', shot.project_id],
      ['film', shot.project_id],
    ])
      void qc.invalidateQueries({ queryKey: k });
    for (const k of ['shot', 'takes', 'preflight', 'render'])
      void qc.invalidateQueries({ queryKey: [k] });
  };
  const join = useMutation({
    mutationFn: (body: SetJoinBody) => api.setJoin(shot.id, body),
    onSettled: refresh,
  });
  const cut = useMutation({
    mutationFn: (jobId: string) => api.setCut(shot.id, jobId),
    onSettled: refresh,
  });
  const { before, after, take, job } = view;
  if (!before && !after) return null;
  const busy = !!job?.busy;
  const step = busy && job.steps.find((s) => s.state === 'now' || s.state === 'problem');

  // The first and last shots have a neighbour on one side only.
  const columns = (card: string, seam: string) =>
    [before && `${card} ${seam}`, card, after && `${seam} ${card}`].filter(Boolean).join(' ');
  const style = {
    '--slim': columns('minmax(0,200px)', 'minmax(3.5rem,1fr)'),
    '--wide': columns('minmax(0,200px)', 'minmax(220px,1fr)'),
  } as CSSProperties;
  const mine = before ? 3 : 1;

  const beside = (s: ShotSeam, side: 'before' | 'after') => (
    <article
      className="row-start-1 flex min-w-0 flex-col gap-1.5 @min-[1010px]:row-span-2"
      style={{ gridColumn: side === 'before' ? 1 : mine + 2 }}
    >
      <Picture
        take={s.take}
        alt={`${side === 'before' ? 'Last' : 'First'} frame of ${s.code}’s take in the cut`}
        faded={s.state === 'waiting' && !s.theirs}
      />
      <span className="text-sm">
        {s.code} <span className="text-muted">{s.title}</span>
      </span>
      {s.take ? (
        <span
          className={`text-[13px] leading-snug ${s.state === 'waiting' && !s.theirs ? 'text-warn' : 'text-[#cfd3e5]'}`}
        >
          Take {s.take.number} in the cut
          {s.take.has_data ? '' : ', joined by its video'}
        </span>
      ) : (
        <span
          className={`text-[13px] leading-snug ${s.state === 'waiting' && !s.theirs && !s.coming ? 'text-warn' : 'text-muted'}`}
        >
          No approved take yet
        </span>
      )}
      <button
        type="button"
        className="min-h-9 self-start text-[13px] text-accent hover:text-accent-soft"
        onClick={() => onPick(s.shot_id)}
      >
        Open {s.code}
      </button>
    </article>
  );

  const seam = (s: ShotSeam, side: 'before' | 'after') => (
    <div
      role="img"
      aria-label={`${side === 'before' ? `${s.code} to ${shot.code}` : `${shot.code} to ${s.code}`}: ${SEAM_LABEL[s.state]}`}
      className="row-start-1 flex min-w-0 flex-col items-center gap-1 self-start @min-[1010px]:px-3"
      style={{ gridColumn: side === 'before' ? 2 : mine + 1 }}
    >
      <span className="flex h-12 w-full items-center justify-center @min-[1010px]:h-16">
        {s.state === 'cut' ? (
          <span className="h-10 border-l-2 border-dashed border-[#75798c]" />
        ) : (
          <JoinMark join={{ state: s.state, note: s.note }} className="w-full" />
        )}
      </span>
      <span className={`text-center text-[13px] leading-tight font-medium ${TONE[s.state]}`}>
        {SEAM_LABEL[s.state]}
      </span>
    </div>
  );

  const choice = (s: ShotSeam, side: 'before' | 'after') => {
    const starts = side === 'before';
    // A shot is made to end on a take that is there already; it can wait for the one before.
    const missing = !starts && s.state === 'cut' && !s.take;
    const on = s.state !== 'cut' && !s.theirs;
    const pick = (one: boolean) => one !== on && join.mutate({ [starts ? 'start' : 'end']: one });
    const option = (label: string, value: boolean, off = false) => (
      <button
        type="button"
        aria-pressed={on === value}
        disabled={off || busy || join.isPending}
        title={off ? `No approved take for ${s.code}` : undefined}
        onClick={() => pick(value)}
        className={`min-h-9 rounded-md px-3 text-[13px] whitespace-nowrap disabled:cursor-default disabled:opacity-45 ${
          on === value ? 'bg-[#423a6a] text-ink' : 'text-muted hover:text-ink'
        }`}
      >
        {label}
      </button>
    );
    return (
      <div
        className={`col-span-full flex flex-wrap items-center gap-x-3 @min-[1010px]:row-start-2 @min-[1010px]:flex-col @min-[1010px]:self-start @min-[1010px]:px-1 ${
          starts ? '@min-[1010px]:col-[2]' : '@min-[1010px]:col-[var(--end)]'
        }`}
        style={{ '--end': mine + 1 } as CSSProperties}
      >
        <span className="w-10 text-[13px] text-muted @min-[1010px]:hidden">
          {starts ? 'Start' : 'End'}
        </span>
        {s.theirs ? (
          <p className="m-0 text-center text-[13px] leading-snug text-muted">
            {starts
              ? `${s.code} is made to end on this shot. Change it there.`
              : `${s.code} carries on from this shot. Change it there.`}
          </p>
        ) : (
          <div
            role="group"
            aria-label={`How ${shot.code} ${starts ? 'starts' : 'ends'}`}
            className="flex rounded-lg bg-[#232532] p-[3px]"
          >
            {option('Cut', false)}
            {option(starts ? `Carry on from ${s.code}` : `End on ${s.code}`, true, missing)}
          </div>
        )}
      </div>
    );
  };

  const notes: ReactNode[] = [before, after]
    .filter((s) => !!s)
    // One line about the cut is enough, and only when nothing is joined.
    .filter((s, n, all) => s.state !== 'cut' || (n === 0 && all.every((x) => x.state === 'cut')))
    .map((s) => (
      <div key={s.shot_id} className="flex flex-wrap items-center gap-x-3">
        <p
          className={`m-0 text-sm ${(s.state === 'waiting' || s.state === 'stale') && !s.fits ? 'text-warn' : 'text-[#cfd3e5]'}`}
        >
          {s.note}
        </p>
        {s.fits && (
          <button
            type="button"
            className={`${btnLink} px-0`}
            disabled={cut.isPending}
            onClick={() => cut.mutate(s.fits!.job_id)}
          >
            Put take {s.fits.number} in the cut
          </button>
        )}
      </div>
    ));

  return (
    <div className="@container flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="m-0 text-[15px] font-medium">Before and after this shot</h2>
        <span className="text-[13px] text-muted">Your choices here change only {shot.code}.</span>
      </div>
      <div
        className="grid grid-cols-(--slim) gap-y-2 @min-[1010px]:grid-cols-(--wide) @min-[1010px]:grid-rows-[auto_1fr]"
        style={style}
      >
        {before && beside(before, 'before')}
        {before && seam(before, 'before')}
        <article
          className="row-start-1 flex min-w-0 flex-col gap-1.5 @min-[1010px]:row-span-2"
          style={{ gridColumn: mine }}
        >
          <div className={`${frame} shadow-[0_0_0_2px_#b5abfc]`}>
            {take?.picture_url && !busy && (
              <Pic src={take.picture_url} alt="" className="h-full w-full object-cover" />
            )}
            {busy && <Sweep />}
          </div>
          <span className="text-sm font-medium">
            {shot.code} <span className="font-normal text-muted">this shot</span>
          </span>
          <span className="text-[13px] leading-snug text-[#cfd3e5]">
            {step
              ? step.name
              : take
                ? `Take ${take.number}${take.in_cut ? ' in the cut' : ', not in the cut'}`
                : 'Not rendered yet'}
          </span>
        </article>
        {after && seam(after, 'after')}
        {after && beside(after, 'after')}
        {before && choice(before, 'before')}
        {after && choice(after, 'after')}
      </div>
      <div aria-live="polite" className="flex flex-col gap-1">
        {notes}
      </div>
      {[before, after].some((s) => s && s.state !== 'cut' && !s.theirs) && (
        <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={shot.hold_look}
            disabled={busy || join.isPending}
            onChange={(e) => join.mutate({ hold_look: e.target.checked })}
            className="mt-0.5 h-[18px] w-[18px] flex-none accent-accent"
          />
          <span>
            Hold the look (experiment)
            <br />
            <span className="text-[13px] text-muted">
              Pulls {shot.code}’s brightness, color and texture back toward the first take of the
              chain. To compare, render once with it off and once with it on, using the same seed.
            </span>
          </span>
        </label>
      )}
      <ErrorText error={join.error ?? cut.error} />
    </div>
  );
}

function Picture({ take, alt, faded }: { take: TakeCard | null; alt: string; faded: boolean }) {
  return take?.picture_url ? (
    <div className={`${frame} outline outline-1 -outline-offset-1 outline-surface`}>
      <Pic
        src={take.picture_url}
        alt={alt}
        className={`h-full w-full object-cover ${faded ? 'opacity-60' : ''}`}
      />
    </div>
  ) : (
    <div className="aspect-video w-full rounded-md border border-dashed border-[#595d6c]" />
  );
}
