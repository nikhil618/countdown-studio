import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Shot } from '@studio/shared';
import { api } from '../api';
import { JoinPicture } from './JoinMark';
import { ErrorText, btnLink, select } from './ui';

/**
 * How the open shot starts and ends: with a cut, or on the take beside it. Only this shot is
 * rendered to fit; what a neighbour does with its own ends is shown, and changed over there.
 */
export function ShotJoins({
  shots,
  shot,
  onPick,
}: {
  shots: Shot[];
  shot: Shot;
  onPick: (id: string) => void;
}) {
  const qc = useQueryClient();
  const i = shots.findIndex((s) => s.id === shot.id);
  const prev = shots[i - 1];
  const next = shots[i + 1];
  const set = useMutation({
    mutationFn: (body: { start?: boolean; end?: boolean }) => api.setJoin(shot.id, body),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['project', shot.project_id] });
      void qc.invalidateQueries({ queryKey: ['shot'] });
      void qc.invalidateQueries({ queryKey: ['preflight'] });
    },
  });
  if (!prev && !next) return null;
  const tone = { joined: 'text-accent', stale: 'text-warn', waiting: 'text-warn', ready: '' };

  const end = (
    label: 'Start' | 'End',
    other: Shot,
    join: Shot['join'],
    /** The join is this shot's own setting. */
    own: boolean,
    text: string,
    theirs: string,
  ) => {
    // A shot is made to end on one that is there already; it can wait for the one before.
    const missing = label === 'End' && !own && !other.cut_job_id;
    return (
      <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-1">
        {join && !own ? (
          <>
            <span className="text-[13px] text-muted">{label}</span>
            <p className="m-0 flex min-h-11 flex-wrap items-center gap-x-1 text-sm">
              {theirs}
              <button type="button" className={btnLink} onClick={() => onPick(other.id)}>
                Open {other.code}
              </button>
            </p>
          </>
        ) : (
          <label className="flex flex-col gap-1 text-[13px] text-muted">
            {label}
            <select
              className={select}
              value={own ? 'one' : 'cut'}
              disabled={set.isPending}
              onChange={(e) =>
                set.mutate({ [label === 'Start' ? 'start' : 'end']: e.target.value === 'one' })
              }
            >
              <option value="cut">Cut, a new view</option>
              <option value="one" disabled={missing}>
                {text}
                {missing ? ' (no take in the cut yet)' : ''}
              </option>
            </select>
          </label>
        )}
        {join && own && (
          <p className={`m-0 text-[13px] ${tone[join.state] || 'text-muted'}`}>{join.note}</p>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      <JoinPicture prev={prev} shot={shot} next={next} />
      <div className="flex flex-wrap gap-x-6 gap-y-3">
        {prev &&
          end(
            'Start',
            prev,
            shot.join,
            shot.join?.kind === 'continues',
            `Carry on from ${prev.code}, no cut`,
            `${prev.code} is made to end on this shot, no cut.`,
          )}
        {next &&
          end(
            'End',
            next,
            next.join,
            next.join?.kind === 'led_into',
            `End on ${next.code}, no cut`,
            `${next.code} carries on from this shot, no cut.`,
          )}
      </div>
      <ErrorText error={set.error} />
    </div>
  );
}
