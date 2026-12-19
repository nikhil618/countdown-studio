import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { ErrorText, btnPrimary, btnQuiet, field, label } from './ui';

const LENGTHS = [15, 30, 60, 90, 120, 180];

/** Asks the music workflow for one or more tracks; each lands in the Library when done. */
export function MakeMusicDialog({
  projectId,
  projectName,
  onClose,
  onQueued,
}: {
  projectId?: string;
  projectName?: string;
  onClose: () => void;
  onQueued: (count: number) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [style, setStyle] = useState('');
  const [lyrics, setLyrics] = useState('');
  const [seconds, setSeconds] = useState(30);
  const [count, setCount] = useState(2);
  const make = useMutation({
    mutationFn: () =>
      api.makeMusic({
        name: name.trim(),
        style: style.trim(),
        lyrics,
        duration_s: seconds,
        count,
        ...(projectId && { project_id: projectId }),
      }),
    onSuccess: (jobs) => {
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      onQueued(jobs.length);
    },
  });
  const ready = !!name.trim() && !!style.trim() && !make.isPending;

  return (
    <Modal title="Make music" onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) make.mutate();
        }}
      >
        <label className={label}>
          Name
          <input
            className={field}
            value={name}
            placeholder="e.g. Main theme"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className={label}>
          Style
          <textarea
            className={`${field} min-h-20`}
            value={style}
            placeholder="Genre, mood, instruments, tempo. e.g. Cinematic orchestral build, warm strings, soft piano, 90 BPM, hopeful"
            onChange={(e) => setStyle(e.target.value)}
          />
        </label>
        <label className={label}>
          Lyrics (leave empty for an instrumental)
          <textarea
            className={`${field} min-h-28`}
            value={lyrics}
            placeholder={'[Verse]\nFirst line…\n[Chorus]\n…'}
            onChange={(e) => setLyrics(e.target.value)}
          />
        </label>
        <div className="flex flex-wrap gap-4">
          <label className={`${label} flex-1`}>
            Length
            <select
              className={field}
              value={seconds}
              onChange={(e) => setSeconds(Number(e.target.value))}
            >
              {LENGTHS.map((s) => (
                <option key={s} value={s}>
                  {s < 60 ? `${s} seconds` : `${s / 60} minute${s === 60 ? '' : 's'}`}
                </option>
              ))}
            </select>
          </label>
          <label className={`${label} flex-1`}>
            Takes
            <select
              className={field}
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="m-0 text-[13px] text-muted">
          Each take uses its own seed and lands in the Library
          {projectName ? ` and in ${projectName}` : ''} when a pod finishes it. Music runs batch
          together, so a pod doesn’t swap models back and forth.
        </p>
        <ErrorText error={make.error} />
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" className={btnQuiet} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={btnPrimary} disabled={!ready}>
            {make.isPending ? 'Queuing…' : `Make ${count} take${count === 1 ? '' : 's'}`}
          </button>
        </div>
      </form>
    </Modal>
  );
}
