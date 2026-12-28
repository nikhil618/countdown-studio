import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { nameList, type ProjectDetail, type ShotReady } from '@studio/shared';
import { api } from '../api';
import { ErrorText, btnLink, btnPrimary, btnQuiet } from './ui';

const STATE: Record<ShotReady['state'], [label: string, color: string]> = {
  fix: ['Needs work', 'text-warn'],
  accept: ['Waiting for you', 'text-accent'],
  ready: ['Ready to render', 'text-accent-soft'],
  staged: ['In a batch', 'text-muted'],
  rendered: ['Has a take', 'text-muted'],
};

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * Where the shots of a scene stand after the Director worked through it: what waits for a yes,
 * what a check stops, and what can be staged. Follows the shots as they change.
 */
export function SceneReady({
  detail,
  ids,
  onOpen,
  onSend,
  onShown,
}: {
  detail: ProjectDetail;
  /** The shots the Director checked. */
  ids: string[];
  onOpen?: (shotId: string) => void;
  /** Left out while the Director can't take a message. */
  onSend?: (text: string) => void;
  /** It turned up, after the chat had already scrolled to its end. */
  onShown?: () => void;
}) {
  const qc = useQueryClient();
  const pid = detail.project.id;
  const there = detail.shots.filter((s) => ids.includes(s.id));
  const mark = there.map((s) => `${s.id}:${s.revision}:${s.status}`).join();
  const found = useQuery({
    // Under the chat, so a decision on one of its cards is seen here too.
    queryKey: ['chat', pid, 'ready', mark],
    queryFn: () =>
      api.shotsReady(
        pid,
        there.map((s) => s.id),
      ),
    enabled: there.length > 0,
    placeholderData: (old) => old,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['project', pid] });
    void qc.invalidateQueries({ queryKey: ['shot'] });
    void qc.invalidateQueries({ queryKey: ['batch'] });
    void qc.invalidateQueries({ queryKey: ['queue'] });
    return qc.invalidateQueries({ queryKey: ['chat', pid] });
  };
  const list = found.data ?? [];
  const waiting = list.filter((s) => s.state === 'accept');
  const accept = useMutation({
    mutationFn: async () => {
      for (const id of waiting.flatMap((s) => s.suggestions))
        await api.decideProposal(pid, id, true);
    },
    onSettled: refresh,
  });
  const ready = list.filter((s) => s.state === 'ready');
  const stage = useMutation({
    mutationFn: () => api.stage(pid, { shot_ids: ready.map((s) => s.shot_id) }),
    onSettled: refresh,
  });
  const shown = list.length > 0;
  const tell = useRef(onShown);
  useEffect(() => {
    tell.current = onShown;
  });
  useEffect(() => {
    if (shown) tell.current?.();
  }, [shown]);
  if (!shown) return <ErrorText error={found.error} />;
  /** Everything about it is decided, so the Director can write its prompt. */
  const unwritten = list.filter(
    (s) =>
      s.state === 'fix' && !s.suggestions.length && s.problems.some((p) => p.code === 'NO_PROMPT'),
  );
  /** What the checks said, with the shots it is about: often the same thing for a whole scene. */
  const said = new Map<string, ShotReady[]>();
  for (const s of list)
    if (s.state !== 'staged' && s.state !== 'rendered')
      for (const { message } of [...s.problems, ...s.warnings])
        said.set(message, [...new Set([...(said.get(message) ?? []), s])]);
  const common = [...said].filter(([, by]) => by.length > 1);
  const staged = list.filter((s) => s.state === 'staged').length;
  const busy = accept.isPending || stage.isPending;
  return (
    <section
      aria-label="Where the scene stands"
      className="flex flex-col gap-3 rounded-lg border border-line bg-[#232532] p-3.5"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="m-0 text-sm font-medium">
          {ready.length === list.length ? 'Ready to render' : 'Where the scene stands'}
        </h3>
        <span className="text-[13px] text-muted">
          {ready.length} of {list.length} ready
        </span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {list.map((s) => {
          const own = [...said].filter(([, by]) => by.length === 1 && by[0] === s);
          return (
            <li key={s.shot_id} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                {onOpen ? (
                  <button
                    type="button"
                    className="min-w-0 text-left hover:underline"
                    onClick={() => onOpen(s.shot_id)}
                  >
                    {s.code} {s.title}
                  </button>
                ) : (
                  <span>
                    {s.code} {s.title}
                  </span>
                )}
                <span className={`shrink-0 text-[13px] ${STATE[s.state][1]}`}>
                  {STATE[s.state][0]}
                </span>
              </div>
              {own.map(([message]) => (
                <p key={message} className="m-0 text-[13px] text-muted">
                  {message}
                </p>
              ))}
            </li>
          );
        })}
      </ul>
      {common.map(([message, by]) => (
        <p key={message} className="m-0 text-[13px] text-muted">
          {by.length === list.length ? 'All shots' : nameList(by.map((s) => s.code))}: {message}
        </p>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        {waiting.length > 0 && (
          <button
            type="button"
            className={btnQuiet}
            disabled={busy}
            onClick={() => accept.mutate()}
          >
            {waiting.length === 1
              ? `Accept the suggestion for ${waiting[0]!.code}`
              : `Accept the suggestions for all ${waiting.length}`}
          </button>
        )}
        {ready.length > 0 && (
          <button
            type="button"
            className={btnPrimary}
            disabled={busy}
            onClick={() => stage.mutate()}
          >
            Stage {count(ready.length, 'shot')}
          </button>
        )}
        {unwritten.length > 0 && onSend && (
          <button
            type="button"
            className={btnLink}
            disabled={busy}
            onClick={() =>
              onSend(
                `Go on with ${nameList(unwritten.map((s) => s.code))}: plan them and pick their pictures again if anything was built since, write their prompts, then check the scene.`,
              )
            }
          >
            Go on with {nameList(unwritten.map((s) => s.code))}
          </button>
        )}
        {staged > 0 && (
          <Link to="/render" className="text-[13px]">
            Open Render to send {staged === 1 ? 'it' : 'them'}
          </Link>
        )}
      </div>
      {ready.length > 0 && (
        <p className="m-0 text-[13px] text-muted">
          Staging puts them in the next batch. Nothing renders until you send it from Render.
        </p>
      )}
      {!!stage.data?.skipped.length && (
        <p role="status" className="m-0 text-[13px] text-warn">
          {stage.data.skipped
            .map((s) => `${s.code} was left out: ${s.problems.map((p) => p.message).join(' ')}`)
            .join(' ')}
        </p>
      )}
      <ErrorText error={accept.error ?? stage.error ?? found.error} />
    </section>
  );
}
