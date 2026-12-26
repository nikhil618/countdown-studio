import { useState, type RefObject } from 'react';
import { useMutation } from '@tanstack/react-query';
import { FILM_FPS, JOIN_FRAMES, type Job } from '@studio/shared';
import { api } from '../api';
import { ErrorText, btnLink, btnPrimary, btnQuiet, input } from './ui';

const sec = (frame: number) => Math.round((frame / FILM_FPS) * 100) / 100;

/** Picks the seconds of a take to make again, and the words for them. */
export function RedoPart({
  take,
  n,
  player,
  busy,
  onQueued,
  onClose,
}: {
  take: Job & { frames: number };
  n: number;
  player: RefObject<HTMLVideoElement | null>;
  /** The shot is rendering already. */
  busy: boolean;
  onQueued: () => void;
  onClose: () => void;
}) {
  // Frames shared with a joined shot stay, or the join would jump.
  const from = take.joins?.after ? JOIN_FRAMES : 0;
  const to = take.frames - (take.joins?.before ? JOIN_FRAMES : 0);
  const clamp = (frame: number) => Math.min(to, Math.max(from, frame));
  const here = () => clamp(Math.round((player.current?.currentTime ?? 0) * FILM_FPS));
  const [start, setStart] = useState(() => String(sec(Math.min(here(), to - FILM_FPS))));
  const [end, setEnd] = useState(() => String(sec(Math.min(here(), to - FILM_FPS) + FILM_FPS)));
  const [prompt, setPrompt] = useState(take.prompt);
  const [first, stop] = [start, end].map((s) => Math.round(Number(s) * FILM_FPS)) as [
    number,
    number,
  ];
  const problem = !(first >= from && stop <= to)
    ? `Stay between ${sec(from)} and ${sec(to)} seconds.${from || to < take.frames ? ' The frames it shares with a joined shot have to stay.' : ''}`
    : first >= stop
      ? 'The end has to come after the start.'
      : first === 0 && stop === take.frames
        ? 'That is the whole take. Render another take instead.'
        : undefined;
  const go = useMutation({
    mutationFn: () => api.redoPart(take.id, { first, last: stop - 1, prompt }),
    onSuccess: () => {
      onQueued();
      onClose();
    },
  });
  const time = (name: string, value: string, set: (s: string) => void, button: string) => (
    <div className="flex min-w-[180px] flex-1 flex-col gap-1">
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        {name}
        <input
          type="number"
          step={0.1}
          min={sec(from)}
          max={sec(to)}
          className={input}
          value={value}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <button
        type="button"
        className={`${btnLink} self-start px-0!`}
        onClick={() => set(String(sec(here())))}
      >
        {button}
      </button>
    </div>
  );
  return (
    <section
      aria-label={`Redo a part of take ${n}`}
      className="flex flex-col gap-3 rounded-lg border border-line bg-[#1b1d2c] p-4"
    >
      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-[15px] font-medium">Redo a part of take {n}</h3>
        <p className="m-0 text-[13px] text-muted">
          Only these seconds are made again. The rest of the picture and all of the sound stay, and
          you get a new take beside this one. Up to about a second on each side can change a little.
        </p>
      </div>
      <div className="flex flex-wrap gap-3">
        {time('From, seconds', start, setStart, 'Start where the video is')}
        {time('To, seconds', end, setEnd, 'End where the video is')}
      </div>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Prompt for this part
        <textarea
          rows={7}
          maxLength={7000}
          className={`${input} resize-y py-2 text-sm leading-normal`}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <span>
          Say what should happen there instead. The same words with a new seed often bring the same
          fault back. The shot’s own prompt doesn’t change.
        </span>
      </label>
      {problem && <p className="m-0 text-[13px] text-warn">{problem}</p>}
      <ErrorText error={go.error} />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={btnPrimary}
          disabled={busy || !!problem || !prompt.trim() || go.isPending}
          onClick={() => go.mutate()}
        >
          {busy ? 'The shot is rendering' : 'Make this part again'}
        </button>
        <button type="button" className={btnQuiet} onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}
