import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ProjectDetail, Shot } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { ErrorText, btnPrimary, btnQuiet, input, label } from './ui';

/** Adds a shot right before or after another, as one take with it or on a new view. */
export function AddShotDialog({
  detail,
  shot,
  side,
  onAdded,
  onClose,
}: {
  detail: ProjectDetail;
  shot: Shot;
  side: 'before' | 'after';
  onAdded: (id: string) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const pid = detail.project.id;
  const i = detail.shots.findIndex((s) => s.id === shot.id);
  /** The shot on the new shot's other side. */
  const other = detail.shots[side === 'after' ? i + 1 : i - 1];
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [seconds, setSeconds] = useState(5);
  const [join, setJoin] = useState<'one' | 'both' | 'cut'>('one');
  const [requestId] = useState(() => crypto.randomUUID());
  const add = useMutation({
    mutationFn: () =>
      api.createShots(pid, {
        request_id: requestId,
        ...(side === 'after' ? { after_shot_id: shot.id } : { before_shot_id: shot.id }),
        ...(join === 'both' &&
          (side === 'after' ? { before_shot_id: other!.id } : { after_shot_id: other!.id })),
        one_take: join !== 'cut',
        shots: [{ part: shot.part, title, description, duration_s: seconds }],
      }),
    onSuccess: async ({ shots }) => {
      await qc.invalidateQueries({ queryKey: ['project', pid] });
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['film', pid] });
      onAdded(shots[0]!.id);
      onClose();
    },
  });
  const [first, second] = side === 'after' ? [shot, other] : [other, shot];
  const splits = second?.join && first;
  const option = (value: typeof join, text: string, about: string) => (
    <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm text-ink">
      <input
        type="radio"
        name="join"
        checked={join === value}
        onChange={() => setJoin(value)}
        className="mt-0.5 h-[18px] w-[18px] flex-none accent-accent"
      />
      <span>
        {text}
        <br />
        <span className="text-[13px] text-muted">{about}</span>
      </span>
    </label>
  );
  return (
    <Modal title={`Add a shot ${side} ${shot.code}`} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <label className={label}>
          Title
          <input
            className={input}
            value={title}
            maxLength={300}
            required
            autoFocus
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className={label}>
          What happens
          <textarea
            className={`${input} py-2.5`}
            rows={3}
            value={description}
            required
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className={label}>
          Length in seconds
          <input
            type="number"
            className={`${input} w-28`}
            min={4}
            max={15}
            step={1}
            required
            value={Number.isNaN(seconds) ? '' : seconds}
            onChange={(e) => setSeconds(e.target.valueAsNumber)}
          />
        </label>
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="pb-1.5 text-[13px] text-muted">How it joins</legend>
          {option(
            'one',
            `One take with ${shot.code}`,
            side === 'after'
              ? 'It starts on the last frames of that shot, from the same camera. No cut.'
              : 'It ends on the first frames of that shot, from the same camera. No cut.',
          )}
          {other &&
            option(
              'both',
              `One take with ${first!.code} and ${second!.code}`,
              'It fills the gap between them with no cut on either side.',
            )}
          {option('cut', 'A new view', 'It starts and ends with a cut.')}
        </fieldset>
        {splits && join !== 'both' && (
          <p className="m-0 text-[13px] text-warn">
            {first.code} and {second.code} play as one take now. A shot between them ends that.
          </p>
        )}
        <ErrorText error={add.error} />
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" className={btnQuiet} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={btnPrimary} disabled={add.isPending}>
            {add.isPending ? 'Adding…' : 'Add shot'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
