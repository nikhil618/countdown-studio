import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CLEANUP_AGES, CLEANUP_PILES, type CleanupPile } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { Spinner } from './Spinner';
import { ErrorText, btnPrimary, btnQuiet, select } from './ui';

const AGE: Record<(typeof CLEANUP_AGES)[number], string> = {
  0: 'Any age',
  1: 'More than a day old',
  7: 'More than a week old',
  30: 'More than a month old',
};
const PILE: Record<CleanupPile, { name: string; one: string; many: string; about: string }> = {
  takes: {
    name: 'Old takes',
    one: 'take',
    many: 'takes',
    about:
      'Shot takes that aren’t in the cut. A shot with none in the cut keeps its newest, and takes that a kept one was joined onto stay.',
  },
  pictures: {
    name: 'Unused build pictures',
    one: 'picture job',
    many: 'picture jobs',
    about:
      'Options you didn’t pick and views you replaced, from builds already saved to the library. Open builds keep all their options.',
  },
  leftovers: {
    name: 'Leftover files',
    one: 'file',
    many: 'files',
    about: 'Files nothing uses any more, like clips of takes and chats you deleted before.',
  },
};

export const space = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)} GB`
    : n >= 1e6
      ? `${Math.round(n / 1e6)} MB`
      : `${Math.ceil(n / 1e3)} KB`;
const counted = (p: CleanupPile, n: number) => `${n} ${n === 1 ? PILE[p].one : PILE[p].many}`;

/** Deletes old takes and unused files for good, after showing how much each would free. */
export function DiskSpace() {
  const qc = useQueryClient();
  const [days, setDays] = useState<(typeof CLEANUP_AGES)[number]>(1);
  const [off, setOff] = useState<CleanupPile[]>([]);
  const [asking, setAsking] = useState(false);
  const found = useQuery({ queryKey: ['cleanup', days], queryFn: () => api.cleanup(days) });
  const d = found.data;
  const picked = CLEANUP_PILES.filter((p) => !off.includes(p) && d && d[p].count > 0);
  const frees = d ? picked.reduce((n, p) => n + d[p].bytes, 0) : 0;
  const go = useMutation({
    mutationFn: () => api.cleanUp({ older_than_days: days, piles: picked }),
    onSuccess: () => {
      setAsking(false);
      // Takes, films, builds and queues can all have changed.
      void qc.invalidateQueries();
    },
  });

  return (
    <section id="space" aria-labelledby="space-h" className="flex flex-col gap-3.5">
      <div className="flex flex-col gap-0.5">
        <h2 id="space-h" className="m-0 text-xl font-medium">
          Disk space
        </h2>
        <p className="m-0 text-[13px] text-muted">
          {d
            ? `Pictures, clips and take data use ${space(d.total_bytes)} on this computer.`
            : 'Pictures, clips and take data stay on this computer until you clean them up.'}
        </p>
      </div>
      <label className="flex max-w-[280px] flex-col gap-1 text-[13px] text-muted">
        Takes and pictures to clean up
        <select
          className={select}
          value={days}
          onChange={(e) => {
            go.reset();
            setDays(Number(e.target.value) as typeof days);
          }}
        >
          {CLEANUP_AGES.map((a) => (
            <option key={a} value={a}>
              {AGE[a]}
            </option>
          ))}
        </select>
      </label>
      {found.isPending && <Spinner label="Adding up" />}
      {d && (
        <ul className="m-0 flex list-none flex-col rounded-xl border border-line p-0">
          {CLEANUP_PILES.map((p) => (
            <li key={p} className="border-b border-line last:border-b-0">
              <label className="flex cursor-pointer items-start gap-3 px-4 py-3 text-[15px]">
                <input
                  type="checkbox"
                  className="mt-0.5 size-[18px] flex-none accent-accent"
                  disabled={d[p].count === 0}
                  checked={picked.includes(p)}
                  onChange={(e) =>
                    setOff((o) => (e.target.checked ? o.filter((x) => x !== p) : [...o, p]))
                  }
                />
                <span className="flex-1">
                  {PILE[p].name}
                  <br />
                  <span className="text-[13px] text-muted">{PILE[p].about}</span>
                </span>
                <span className="flex-none text-right text-sm text-muted">
                  {d[p].count === 0 ? (
                    'None'
                  ) : (
                    <>
                      {space(d[p].bytes)}
                      <br />
                      <span className="text-[13px] text-faint">{counted(p, d[p].count)}</span>
                    </>
                  )}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className={btnQuiet}
          disabled={!picked.length || go.isPending}
          onClick={() => setAsking(true)}
        >
          {picked.length ? `Clean up ${space(frees)}` : 'Nothing to clean up'}
        </button>
        {go.data && (
          <p role="status" className="m-0 text-[13px] text-muted">
            Freed {space(go.data.freed_bytes)}.
          </p>
        )}
        <ErrorText error={found.error} />
      </div>
      {asking && d && (
        <Modal title={`Delete ${space(frees)} for good?`} onClose={() => setAsking(false)}>
          <p className="m-0 text-[15px]">
            This deletes {picked.map((p) => counted(p, d[p].count)).join(', ')}. It can’t be undone,
            and restoring a backup won’t bring the files back.
          </p>
          <p className="m-0 text-[13px] text-muted">
            The cut, the library and everything still in use stay as they are. Takes that remain can
            move down a number.
          </p>
          <ErrorText error={go.error} />
          <div className="flex flex-wrap justify-end gap-3">
            <button type="button" className={btnQuiet} onClick={() => setAsking(false)}>
              Keep them
            </button>
            <button
              type="button"
              disabled={go.isPending}
              onClick={() => go.mutate()}
              className={`${btnPrimary} bg-warn!`}
            >
              {go.isPending ? 'Deleting…' : 'Delete for good'}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
