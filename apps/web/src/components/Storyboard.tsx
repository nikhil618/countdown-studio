import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Shot, ShotStoryboards, Storyboard, StoryboardPanel } from '@studio/shared';
import { api } from '../api';
import { Pic } from './Pic';
import { ErrorText, Working, btnLink, btnPrimary, btnQuiet, field } from './ui';

const inWork = (p: StoryboardPanel) =>
  p.takes.some((t) => t.status === 'waiting' || t.status === 'making');

/** A shot's storyboards, looked at again while panels are being drawn. */
function useStoryboards(shot: Shot) {
  const qc = useQueryClient();
  const key = ['storyboards', shot.id];
  const query = useQuery({
    // The shot's own changes can put a storyboard out of date.
    queryKey: [...key, shot.revision],
    queryFn: () => api.storyboards(shot.id),
    refetchInterval: (q) =>
      q.state.data?.versions.some((v) => v.panels.some(inWork)) ? 2000 : false,
  });
  const act = useMutation({
    mutationFn: (work: () => Promise<ShotStoryboards>) => work(),
    onSuccess: (data) => {
      qc.setQueriesData({ queryKey: key }, data);
      void qc.invalidateQueries({ queryKey: ['preflight', shot.id] });
    },
  });
  return { query, act };
}

/** One storyboard in a shot's chat: pick or retake each panel, then merge them into one picture. */
export function StoryboardCard({
  shot,
  id,
  onSend,
}: {
  shot: Shot;
  id: string;
  onSend?: (text: string) => void;
}) {
  const { query, act } = useStoryboards(shot);
  const all = query.data;
  const b = all?.versions.find((v) => v.id === id);
  if (!b) return query.error ? <ErrorText error={query.error} /> : <Working />;
  const left = b.panels.filter((p) => !p.picked).length;
  const using = all?.in_use === b.id;
  const merged = !!b.sheet_url && b.sheet_current;
  return (
    <section
      aria-label={`Storyboard ${b.number}`}
      className="flex flex-col gap-3 rounded-lg border border-accent/45 bg-[#232532] p-3.5"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="m-0 text-sm font-medium">
          {shot.code}, storyboard {b.number}
        </h3>
        <span className="text-[13px] text-muted">
          {left
            ? `${b.panels.length - left} of ${b.panels.length} panels ready`
            : merged
              ? using
                ? 'Merged, in use'
                : 'Merged'
              : 'Ready to merge'}
        </span>
      </div>
      {b.shot_changed && (
        <p className="m-0 text-[13px] text-warn">
          {shot.code} changed after this was drawn. Make a new storyboard if it no longer fits.
        </p>
      )}
      <ol className="m-0 grid list-none grid-cols-2 gap-3 p-0">
        {b.panels.map((p, i) => (
          <Panel
            key={i}
            p={p}
            n={i + 1}
            busy={act.isPending}
            onPick={(job) => act.mutate(() => api.pickPanel(b.id, i + 1, job))}
            onRetake={(view) => act.mutate(() => api.retakePanel(b.id, i + 1, view))}
          />
        ))}
      </ol>
      {merged && (
        <figure className="m-0 flex flex-col gap-1.5">
          <Pic
            src={b.sheet_url!}
            side={1280}
            alt={`Storyboard ${b.number}, merged`}
            className="w-full rounded"
          />
          <figcaption className="text-[13px] text-muted">
            {using
              ? all.send && !all.send_problem
                ? 'The prompt writer follows this picture, and it goes to H3 with the render.'
                : 'The prompt writer follows this picture. It isn’t sent to H3.'
              : 'Another storyboard is in use, or none.'}
          </figcaption>
        </figure>
      )}
      <div className="flex flex-wrap gap-2">
        {!merged ? (
          <button
            type="button"
            className={btnPrimary}
            disabled={!!left || act.isPending}
            onClick={() => act.mutate(() => api.mergeStoryboard(b.id))}
          >
            {b.sheet_url ? 'Merge again' : 'Merge into one storyboard'}
          </button>
        ) : using ? (
          <button
            type="button"
            className={btnPrimary}
            disabled={!onSend}
            onClick={() =>
              onSend?.(`Write the prompt for ${shot.code} from storyboard ${b.number}.`)
            }
          >
            Write the prompt from it
          </button>
        ) : (
          <button
            type="button"
            className={btnQuiet}
            disabled={act.isPending}
            onClick={() => act.mutate(() => api.useStoryboard(shot.id, { storyboard_id: b.id }))}
          >
            Use this storyboard
          </button>
        )}
      </div>
      <ErrorText error={act.error} />
    </section>
  );
}

function Panel({
  p,
  n,
  busy,
  onPick,
  onRetake,
}: {
  p: StoryboardPanel;
  n: number;
  busy: boolean;
  onPick: (jobId: string) => void;
  onRetake: (view?: string) => void;
}) {
  /** The panel's words, while they are being changed. */
  const [edit, setEdit] = useState<string | null>(null);
  const pick = p.takes.find((t) => t.job_id === p.picked);
  const last = p.takes.at(-1);
  const ready = p.takes.filter((t) => t.status === 'ready');
  const working = inWork(p);
  return (
    <li
      aria-label={`Panel ${n}`}
      className={`flex min-w-0 flex-col gap-1.5 ${edit === null ? '' : 'col-span-2'}`}
    >
      {pick?.url ? (
        <Pic
          src={pick.url}
          alt={`Panel ${n}, ${p.caption}`}
          className="aspect-video w-full rounded bg-[#262837] object-contain"
        />
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded bg-[#262837] p-2 text-center text-[13px] text-muted">
          {last?.status === 'making'
            ? 'Being drawn'
            : last?.status === 'waiting'
              ? last.waiting_for
              : (last?.error ?? 'No picture')}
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
                className="block h-8 w-14 rounded-sm object-cover"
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
          aria-label={edit === null ? `Retake panel ${n}` : `Retake panel ${n} with my words`}
          className={btnLink}
          disabled={busy || working || edit?.trim() === ''}
          onClick={() => {
            onRetake(edit?.trim());
            setEdit(null);
          }}
        >
          {edit === null ? 'Retake' : 'Retake with my words'}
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
        <button
          type="button"
          className={btnLink}
          disabled={act.isPending}
          onClick={() => set(null)}
        >
          Stop using it
        </button>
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
          A panel changed since these were merged. Merge again in the chat to use it.
        </p>
      )}
      {all.send_problem && <p className="m-0 text-sm text-warn">{all.send_problem}</p>}
      <ErrorText error={act.error} />
    </section>
  );
}
