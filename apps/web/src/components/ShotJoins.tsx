import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { JoinKind, Shot } from '@studio/shared';
import { api } from '../api';
import { ErrorText, select } from './ui';

/** How a shot meets the ones on each side: with a cut, or as one unbroken take. */
export function ShotJoins({ shots, shot }: { shots: Shot[]; shot: Shot }) {
  const i = shots.findIndex((s) => s.id === shot.id);
  const prev = shots[i - 1];
  const next = shots[i + 1];
  if (!prev && !next) return null;
  return (
    <div className="flex flex-wrap gap-x-6 gap-y-3">
      {prev && <JoinPicker label="Start" first={prev} second={shot} />}
      {next && <JoinPicker label="End" first={shot} second={next} />}
    </div>
  );
}

function JoinPicker({ label, first, second }: { label: string; first: Shot; second: Shot }) {
  const qc = useQueryClient();
  const set = useMutation({
    mutationFn: (kind: JoinKind) => api.setJoin(second.id, kind),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['project', second.project_id] });
      void qc.invalidateQueries({ queryKey: ['shot'] });
      void qc.invalidateQueries({ queryKey: ['preflight'] });
    },
  });
  const join = second.join;
  const tone = { joined: 'text-accent', stale: 'text-warn', waiting: 'text-warn', ready: '' };
  return (
    <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-1">
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        {label}, {first.code} to {second.code}
        <select
          className={select}
          value={join?.kind ?? 'cut'}
          disabled={set.isPending}
          onChange={(e) => set.mutate(e.target.value as JoinKind)}
        >
          <option value="cut">Cut to a new view</option>
          <option value="continues">
            One take, {second.code} carries on from {first.code}
          </option>
          <option value="led_into">
            One take, {first.code} leads into {second.code}
          </option>
        </select>
      </label>
      {join && <p className={`m-0 text-[13px] ${tone[join.state] || 'text-muted'}`}>{join.note}</p>}
      <ErrorText error={set.error} />
    </div>
  );
}
