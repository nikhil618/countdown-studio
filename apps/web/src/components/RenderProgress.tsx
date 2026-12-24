import { useEffect, useState } from 'react';
import { inMinutes, type RenderStep, type ShotRender } from '@studio/shared';

const DOT = {
  todo: 'border-[#595d6c]',
  now: 'border-accent bg-ground',
  done: 'border-accent bg-accent',
  problem: 'border-warn bg-warn',
};

/** What the next render is made from, or what the one under way was sent with. */
export function RenderPlan({ plan }: { plan: ShotRender['plan'] }) {
  const rows = [
    ['Starts', plan.starts],
    ['Ends', plan.ends],
    ['Look', plan.look],
    ['Guide', plan.guide ?? null],
    ['Size', plan.size],
    ['Workflow', plan.workflow],
    ['Seed', plan.seed ?? 'A new one'],
  ] as const;
  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1.5 text-[13px]">
      {rows.map(
        ([k, v]) =>
          v !== null && (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd className="m-0">{v}</dd>
            </div>
          ),
      )}
    </dl>
  );
}

export function RenderProgress({ job }: { job: NonNullable<ShotRender['job']> }) {
  return (
    <ol
      aria-label="Render progress"
      className="m-0 flex list-none flex-col rounded-[10px] bg-[#1b1d2c] px-4 py-3.5"
    >
      {job.steps.map((s, i) => (
        <li
          key={s.name}
          aria-current={s.state === 'now' ? 'step' : undefined}
          className="flex gap-3"
        >
          <span aria-hidden="true" className="flex w-3.5 flex-none flex-col items-center">
            <span className={`mt-1 box-border h-3 w-3 rounded-full border-2 ${DOT[s.state]}`} />
            {i < job.steps.length - 1 && (
              <span
                className={`min-h-2.5 w-0.5 flex-1 ${s.state === 'done' ? 'bg-accent' : 'bg-surface'}`}
              />
            )}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 pb-3">
            <span
              className={`text-sm ${s.state === 'todo' ? 'text-muted' : ''} ${s.state === 'now' ? 'font-medium' : ''}`}
            >
              {s.name}
              <span className="sr-only">{SAY[s.state]}</span>
            </span>
            {s.state === 'now' && job.render_started_at ? (
              <Elapsed since={job.render_started_at} estimate={job.estimate} />
            ) : (
              <span className={`text-xs ${s.state === 'problem' ? 'text-warn' : 'text-muted'}`}>
                {s.detail}
              </span>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

const SAY: Record<RenderStep['state'], string> = {
  todo: ', to do',
  now: ', now',
  done: ', done',
  problem: ', needs a look',
};

function Elapsed({
  since,
  estimate,
}: {
  since: string;
  estimate: NonNullable<ShotRender['job']>['estimate'];
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const gone = Math.max(0, (now - Date.parse(since)) / 1000);
  if (!estimate)
    return (
      <span className="text-xs text-muted">
        {inMinutes(gone)} so far. No earlier render to compare it with.
      </span>
    );
  return (
    <>
      <span className="text-xs text-muted">
        {inMinutes(gone)} of about {inMinutes(estimate.seconds)}, from the last{' '}
        {estimate.renders === 1 ? 'render' : `${estimate.renders} renders`}.
      </span>
      <div className="mt-1 h-1 overflow-hidden rounded-sm bg-surface">
        <div
          className="h-full bg-accent"
          style={{ width: `${Math.min(96, (gone / estimate.seconds) * 100)}%` }}
        />
      </div>
    </>
  );
}
