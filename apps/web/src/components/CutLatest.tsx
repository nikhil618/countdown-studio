import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Film } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { ErrorText, btnPrimary, btnQuiet } from './ui';

const n = (k: number, what: string) => `${k} ${what}${k === 1 ? '' : 's'}`;

/** Puts the newest take of every shot in the cut, after showing which choices that replaces. */
export function CutLatest({ film }: { film: Film }) {
  const qc = useQueryClient();
  const [asking, setAsking] = useState(false);
  const use = useMutation({
    mutationFn: () => api.cutLatest(film.project_id),
    onSuccess: (now) => {
      qc.setQueryData(['film', film.project_id], now);
      setAsking(false);
    },
    onSettled: () => {
      for (const key of ['film', 'project', 'shot', 'projects'])
        void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  const change = film.shots.filter((s) => s.latest);
  const replaced = change.filter((s) => s.clip?.chosen);
  const added = change.length - replaced.length;
  const drafts = change.filter((s) => s.latest!.draft).length;
  if (!change.length && !asking)
    return film.shots.some((s) => s.clip) ? (
      <span role="status" className="text-sm text-muted">
        Every take in the cut is the latest
      </span>
    ) : null;
  return (
    <>
      <button
        type="button"
        className={btnQuiet}
        onClick={() => {
          use.reset();
          // Takes can have finished since the page was opened.
          void qc.invalidateQueries({ queryKey: ['film', film.project_id] });
          setAsking(true);
        }}
      >
        Use all latest takes
      </button>
      {asking && (
        <Modal title="Use all latest takes in the cut?" onClose={() => setAsking(false)}>
          {added > 0 && (
            <p className="m-0 text-sm">
              {n(added, 'shot')} with no take in the cut {added === 1 ? 'gets its' : 'get their'}{' '}
              newest one.
            </p>
          )}
          {replaced.length > 0 && (
            <div className="flex flex-col gap-2 text-sm">
              <p className="m-0 text-warn">
                It replaces the take you chose for {n(replaced.length, 'shot')}:
              </p>
              <p className="m-0 max-h-40 overflow-y-auto text-muted">
                {replaced.map((s) => s.code).join(', ')}
              </p>
            </div>
          )}
          {drafts > 0 && (
            <p className="m-0 text-sm text-warn">
              {drafts} of the latest takes {drafts === 1 ? 'is a draft' : 'are drafts'}.
            </p>
          )}
          <p className="m-0 text-sm text-muted">
            Shots without a finished take stay as they are. No take is deleted, so you can choose an
            older one again.
          </p>
          <ErrorText error={use.error} />
          <div className="flex justify-end gap-2">
            <button type="button" className={btnQuiet} onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={use.isPending || !change.length}
              onClick={() => use.mutate()}
            >
              Use {n(change.length, 'latest take')}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
