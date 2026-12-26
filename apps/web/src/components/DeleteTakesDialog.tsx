import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { TAKE_REASONS, type Job, type Shot, type TakeReason } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { Chip, ErrorText, btnPrimary, btnQuiet } from './ui';

/** Delete one take, or all of a shot's takes, and keep the shot. */
export function DeleteTakesDialog({
  shot,
  takes,
  name,
  renumbers,
  onDeleted,
  onClose,
}: {
  shot: Shot;
  takes: Job[];
  /** "take 2" or "all 3 takes". */
  name: string;
  /** Newer takes move down a number. */
  renumbers: boolean;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [reason, setReason] = useState<TakeReason>();
  const one = takes.length === 1;
  const inCut = takes.some((t) => t.id === shot.cut_job_id);
  const remove = useMutation({
    mutationFn: () =>
      api.deleteTakes(
        shot.id,
        takes.map((t) => t.id),
        reason,
      ),
    onSuccess: () => {
      onDeleted();
      for (const key of [
        'projects',
        'batch',
        'costs',
        'jobs',
        'queue-counts',
        'conversations',
        'film',
      ])
        void qc.invalidateQueries({ queryKey: [key] });
      onClose();
    },
  });
  return (
    <Modal title={`Delete ${name} of ${shot.code}?`} onClose={onClose}>
      <p className="m-0 text-[15px] text-ink">
        {one ? 'This take and its note leave' : 'These takes and their notes leave'} the studio for
        good, and the shot’s totals stop counting {one ? 'its' : 'their'} render time and cost. The
        shot stays, with its prompt, references and chat.
        {inCut && ` ${one ? 'It is' : 'One of them is'} in the cut, so the cut loses it.`}
      </p>
      <p className="m-0 text-[13px] text-muted">
        The Film page still counts {one ? 'it' : 'them'} in how many takes a shot needs. The clip{' '}
        {one ? 'file stays' : 'files stay'} on your disk until you clean up under Settings, Disk
        space.
        {renumbers && ' Newer takes move down a number.'}
      </p>
      <div role="group" aria-label="What was wrong" className="flex flex-col gap-2">
        <span className="text-[13px] text-muted">
          What was wrong? Optional. The Film page counts it, so you can see what fails most.
        </span>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(TAKE_REASONS) as TakeReason[]).map((r) => (
            <Chip key={r} on={reason === r} onClick={() => setReason(reason === r ? undefined : r)}>
              {TAKE_REASONS[r]}
            </Chip>
          ))}
        </div>
      </div>
      <ErrorText error={remove.error} />
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" className={btnQuiet} onClick={onClose}>
          Keep {one ? 'it' : 'them'}
        </button>
        <button
          type="button"
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
          className={`${btnPrimary} bg-warn!`}
        >
          {remove.isPending ? 'Deleting…' : one ? 'Delete take' : 'Delete takes'}
        </button>
      </div>
    </Modal>
  );
}
