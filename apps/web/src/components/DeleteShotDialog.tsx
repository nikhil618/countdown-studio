import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ProjectDetail, Shot } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { ErrorText, btnPrimary, btnQuiet } from './ui';

/** Do any codes change when this shot goes? Codes count shots within their part. */
function renumbers(shots: Shot[], shot: Shot) {
  const later = shots.slice(shots.findIndex((s) => s.id === shot.id) + 1);
  const alone = !shots.some((s) => s.id !== shot.id && s.part === shot.part);
  return alone ? later.length > 0 : later.some((s) => s.part === shot.part);
}

/** Delete a shot for good, then show the one after it (or before, at the end). */
export function DeleteShotDialog({
  detail,
  shot,
  takes,
  onPick,
  onClose,
}: {
  detail: ProjectDetail;
  shot: Shot;
  takes: number;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const pid = detail.project.id;
  const remove = useMutation({
    mutationFn: () => api.deleteShot(shot.id, shot.revision),
    onSuccess: () => {
      const i = detail.shots.findIndex((s) => s.id === shot.id);
      const next = detail.shots[i + 1] ?? detail.shots[i - 1];
      if (next) onPick(next.id);
      // Off the screen at once; the refresh brings the new codes.
      qc.setQueryData<ProjectDetail>(
        ['project', pid],
        (d) => d && { ...d, shots: d.shots.filter((s) => s.id !== shot.id) },
      );
      for (const key of [
        ['project', pid],
        ['projects'],
        ['chat', pid],
        ['conversations', pid],
        ['batch', pid],
        ['costs', pid],
        ['jobs'],
        ['queue-counts'],
        ['problems'],
        ['library'],
      ])
        void qc.invalidateQueries({ queryKey: key });
      onClose();
    },
    // It may have changed since it was loaded: get it again, so a second try works.
    onError: () => void qc.invalidateQueries({ queryKey: ['project', pid] }),
  });

  return (
    <Modal title={`Delete ${shot.code}, ${shot.title}?`} onClose={onClose}>
      <p className="m-0 text-[15px] text-ink">
        This deletes the shot for good, along with{' '}
        {takes > 0 && `its ${takes} rendered take${takes === 1 ? '' : 's'}, `}
        its prompt, its own Director chat and any render still waiting. Characters, places and other
        references stay in your library.
      </p>
      {renumbers(detail.shots, shot) && (
        <p className="m-0 text-[13px] text-muted">
          Shots after it get new numbers, so an old chat message may name a shot by its old one.
        </p>
      )}
      {takes > 0 && (
        <p className="m-0 text-[13px] text-muted">
          To delete only a rendered video and keep the shot, go to{' '}
          <Link to="/direct/$shotId/takes" params={{ shotId: shot.id }}>
            Takes and prompt
          </Link>
          .
        </p>
      )}
      <ErrorText error={remove.error} />
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" className={btnQuiet} onClick={onClose}>
          Keep it
        </button>
        <button
          type="button"
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
          className={`${btnPrimary} bg-warn!`}
        >
          {remove.isPending ? 'Deleting…' : 'Delete shot'}
        </button>
      </div>
    </Modal>
  );
}
