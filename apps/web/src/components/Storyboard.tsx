import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { Shot, ShotStoryboards, Storyboard, StoryboardPanel } from '@studio/shared';
import { api } from '../api';
import { Pic } from './Pic';
import { ErrorText, Working, btnLink, btnPrimary, btnQuiet, field } from './ui';

export const inWork = (p: StoryboardPanel) =>
  p.takes.some((t) => t.status === 'waiting' || t.status === 'making');

/** A shot's storyboards, looked at again while panels are being drawn. */
export function useStoryboards(shot: Shot | undefined) {
  const qc = useQueryClient();
  const key = ['storyboards', shot?.id];
  const query = useQuery({
    // The shot's own changes can put a storyboard out of date.
    queryKey: [...key, shot?.revision],
    queryFn: () => api.storyboards(shot!.id),
    enabled: !!shot,
    refetchInterval: (q) =>
      q.state.data?.versions.some((v) => v.panels.some(inWork)) ? 2000 : false,
  });
  const act = useMutation({
    mutationFn: (work: () => Promise<ShotStoryboards>) => work(),
    onSuccess: (data) => {
      qc.setQueriesData({ queryKey: key }, data);
      void qc.invalidateQueries({ queryKey: ['preflight', shot?.id] });
      void qc.invalidateQueries({ queryKey: ['library', 'storyboards'] });
    },
  });
  return { query, act };
}

/** How far a storyboard is, in a few words. */
export function boardState(b: Storyboard, using: boolean): string {
  const left = b.panels.filter((p) => !p.picked).length;
  if (left) return `${b.panels.length - left} of ${b.panels.length} panels ready`;
  if (!b.sheet_url) return 'Ready to merge';
  if (!b.sheet_current) return 'Changed, merge again';
  return using ? 'Merged, in use' : 'Merged';
}

/** The merged picture, or the panels so far in the same places. */
export function BoardCover({ b, alt }: { b: Storyboard; alt: string }) {
  if (b.sheet_url && b.sheet_current)
    return <Pic src={b.sheet_url} alt={alt} className="h-full w-full object-contain" />;
  return (
    <span className="grid h-full w-full auto-rows-fr grid-cols-2 gap-0.5">
      {b.panels.map((p, i) => {
        const url = p.takes.find((t) => t.job_id === p.picked)?.url;
        return url ? (
          <Pic
            key={i}
            src={url}
            alt=""
            className="h-full min-h-0 w-full bg-[#262837] object-cover"
          />
        ) : (
          <span
            key={i}
            className="flex items-center justify-center bg-[#262837] text-[13px] text-faint"
          >
            {i + 1}
          </span>
        );
      })}
    </span>
  );
}

/** The newest storyboard is merged as it is now, and the shot follows it. */
export const boardDone = (all?: ShotStoryboards) => {
  const b = all?.versions[0];
  return !!b?.sheet_url && b.sheet_current && all?.in_use === b.id;
};

/** Opens a shot's storyboard: its chat and panels, in the Library. */
export function BoardLink({
  shotId,
  className,
  children,
}: {
  shotId: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <Link to="/library/storyboards/$shotId" params={{ shotId }} className={className}>
      {children}
    </Link>
  );
}

/** A shot's newest storyboard in the shot's own chat: how far it is, and the way to it. */
export function StoryboardCard({
  shot,
  all,
  onSend,
}: {
  shot: Shot;
  all: ShotStoryboards;
  onSend?: (text: string) => void;
}) {
  const b = all.versions[0];
  if (!b) return null;
  const write = boardDone(all);
  return (
    <section
      aria-label={`Storyboard ${b.number}`}
      className="flex flex-col gap-3 rounded-lg border border-accent/45 bg-[#232532] p-3.5"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="m-0 text-sm font-medium">
          {shot.code}, storyboard {b.number}
        </h3>
        <span className="text-[13px] text-muted">{boardState(b, all.in_use === b.id)}</span>
      </div>
      <span className="block aspect-video w-full overflow-hidden rounded">
        <BoardCover b={b} alt={`Storyboard ${b.number}, merged`} />
      </span>
      <div className="flex flex-wrap gap-2">
        {write && (
          <button
            type="button"
            className={btnPrimary}
            disabled={!onSend}
            onClick={() => onSend?.(promptFrom(shot, b))}
          >
            Write the prompt from it
          </button>
        )}
        <BoardLink shotId={shot.id} className={write ? btnQuiet : btnPrimary}>
          {write ? 'Open the storyboard' : 'Carry on with it'}
        </BoardLink>
      </div>
    </section>
  );
}

/** What the Director is asked once a storyboard is merged. */
export const promptFrom = (shot: Shot, b: Storyboard) =>
  `Write the prompt for ${shot.code} from storyboard ${b.number}.`;

export function Panel({
  p,
  n,
  busy,
  onPick,
  onDraw,
}: {
  p: StoryboardPanel;
  n: number;
  busy: boolean;
  onPick: (jobId: string) => void;
  onDraw: (view?: string) => void;
}) {
  /** The panel's words, while they are being changed. */
  const [edit, setEdit] = useState<string | null>(null);
  const pick = p.takes.find((t) => t.job_id === p.picked);
  const last = p.takes.at(-1);
  const ready = p.takes.filter((t) => t.status === 'ready');
  const working = inWork(p);
  const draw = p.takes.length ? 'Retake' : 'Draw';
  return (
    <li aria-label={`Panel ${n}`} className="flex min-w-0 flex-col gap-1.5">
      {pick?.url ? (
        <Pic
          src={pick.url}
          side={1280}
          alt={`Panel ${n}, ${p.caption}`}
          className="aspect-video w-full rounded bg-[#262837] object-contain"
        />
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded bg-[#262837] p-2 text-center text-[13px] text-muted">
          {last?.status === 'making'
            ? 'Being drawn'
            : last?.status === 'waiting'
              ? last.waiting_for
              : (last?.error ?? 'Not drawn yet')}
        </div>
      )}
      {working && <Working />}
      {working && pick && <p className="m-0 text-[13px] text-muted">Drawing a new take</p>}
      {!working && pick && last?.status === 'failed' && (
        <p className="m-0 text-[13px] text-warn">The last retake failed. {last.error}</p>
      )}
      <p className="m-0 text-[13px]">
        {n}. {p.caption} <span className="text-faint">{p.moment}</span>
      </p>
      {ready.length > 1 && (
        <div role="group" aria-label={`Takes of panel ${n}`} className="flex flex-wrap gap-1.5">
          {ready.map((t, i) => (
            <button
              key={t.job_id}
              type="button"
              aria-pressed={t.job_id === p.picked}
              aria-label={`Use take ${i + 1} of panel ${n}`}
              disabled={busy}
              onClick={() => onPick(t.job_id)}
              className={`rounded p-0.5 ${t.job_id === p.picked ? 'bg-accent' : 'bg-transparent'}`}
            >
              <Pic
                src={t.url!}
                alt=""
                data-no-zoom
                className="block h-12 w-[84px] rounded-sm object-cover"
              />
            </button>
          ))}
        </div>
      )}
      {edit !== null && (
        <textarea
          aria-label={`What panel ${n} shows`}
          rows={7}
          value={edit}
          onChange={(e) => setEdit(e.target.value)}
          className={`${field} resize-y leading-normal`}
        />
      )}
      <div className="flex flex-wrap gap-x-1">
        <button
          type="button"
          aria-label={edit === null ? `${draw} panel ${n}` : `${draw} panel ${n} with my words`}
          className={p.takes.length ? btnLink : btnQuiet}
          disabled={busy || working || edit?.trim() === ''}
          onClick={() => {
            onDraw(edit?.trim());
            setEdit(null);
          }}
        >
          {edit === null ? draw : `${draw} with my words`}
        </button>
        <button
          type="button"
          aria-label={edit === null ? `Edit panel ${n}` : `Discard edits to panel ${n}`}
          className={btnLink}
          onClick={() => setEdit(edit === null ? p.view : null)}
        >
          {edit === null ? 'Edit' : 'Discard'}
        </button>
      </div>
    </li>
  );
}

/** The storyboard a shot follows, on its page: see it, keep it from H3, or stop using it. */
export function StoryboardInUse({ shot }: { shot: Shot }) {
  const { query, act } = useStoryboards(shot);
  const all = query.data;
  const b: Storyboard | undefined = all?.versions.find((v) => v.id === all.in_use);
  if (!all || !b?.sheet_url) return null;
  const set = (storyboard_id: string | null, send?: boolean) =>
    act.mutate(() => api.useStoryboard(shot.id, { storyboard_id, send }));
  return (
    <section
      aria-label="Storyboard in use"
      className="flex flex-col gap-2.5 border-t border-line pt-3.5"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-[15px] font-medium">Storyboard {b.number}</h2>
        <span className="flex flex-wrap">
          <Link
            to="/library/storyboards/$shotId"
            params={{ shotId: shot.id }}
            search={{ version: b.number }}
            className={btnLink}
          >
            Open in the Library
          </Link>
          <button
            type="button"
            className={btnLink}
            disabled={act.isPending}
            onClick={() => set(null)}
          >
            Stop using it
          </button>
        </span>
      </div>
      <Pic
        src={b.sheet_url}
        side={1280}
        alt={`Storyboard ${b.number} of ${shot.code}`}
        className="max-h-[40dvh] w-full max-w-[760px] rounded object-contain object-left"
      />
      <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm">
        <input
          type="checkbox"
          checked={all.send}
          disabled={act.isPending}
          onChange={(e) => set(b.id, e.target.checked)}
          className="mt-0.5 h-[18px] w-[18px] accent-accent"
        />
        <span>
          Send it to H3 with each render
          <br />
          <span className="text-[13px] text-muted">
            It goes as one more reference picture. The prompt follows the storyboard either way.
          </span>
        </span>
      </label>
      {!b.sheet_current && (
        <p className="m-0 text-sm text-warn">
          A panel changed since these were merged. Merge again in the Library to use it.
        </p>
      )}
      {all.send_problem && <p className="m-0 text-sm text-warn">{all.send_problem}</p>}
      <ErrorText error={act.error} />
    </section>
  );
}
