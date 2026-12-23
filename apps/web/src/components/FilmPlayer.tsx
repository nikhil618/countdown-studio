import { useCallback, useEffect, useRef, useState } from 'react';
import type { FilmShot, FrameShape } from '@studio/shared';
import { btnPrimary } from './ui';

const RATIO: Record<FrameShape, number> = {
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '1:1': 1,
  '2.39:1': 2.39,
};

export const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s + 1e-6));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/** Where the film is: a shot, and seconds into what it plays. `n` changes on every jump. */
export type At = { i: number; t: number; n: number };

/**
 * Plays the film straight from its clips and title cards, one after another. The next clip loads
 * while this one plays, so there is little or no pause between them.
 */
export function FilmPlayer({
  shots,
  frame,
  at,
  onAt,
}: {
  shots: FilmShot[];
  frame: FrameShape;
  at: At;
  onAt: (at: At) => void;
}) {
  const [playing, setPlaying] = useState(false);
  /** Clips the browser couldn't play; they show as cards. */
  const [broken, setBroken] = useState<string[]>([]);
  const videos = useRef(new Map<string, HTMLVideoElement>());
  const now = useRef(at);
  useEffect(() => {
    now.current = at;
  }, [at]);

  const clipAt = useCallback(
    (i: number) => {
      const c = shots[i]?.clip;
      return c && !broken.includes(c.job_id) ? c : null;
    },
    [shots, broken],
  );
  const shot = shots[at.i]!;
  const clip = clipAt(at.i);
  const starts = shots.map((_, i) => shots.slice(0, i).reduce((a, s) => a + s.length_s, 0));
  const total = shots.reduce((a, s) => a + s.length_s, 0);

  // Load this clip and the next few shots' first clip, and drop the rest.
  const loaded = [clip, ...[1, 2, 3].map((d) => clipAt(at.i + d))].filter((c) => !!c).slice(0, 2);

  // On a jump, a new clip or a new trim: put the video at the right moment.
  useEffect(() => {
    if (!clip) return;
    const v = videos.current.get(clip.job_id);
    if (v) v.currentTime = clip.trim_start_s + now.current.t;
  }, [at.i, at.n, clip?.job_id, clip?.trim_start_s]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    for (const [id, v] of videos.current) {
      if (playing && id === clip?.job_id)
        void v.play().catch((e: unknown) => {
          // Moving on to the next clip interrupts this one, which is fine.
          if ((e as Error).name === 'NotAllowedError') setPlaying(false);
        });
      else v.pause();
    }
  }, [playing, at.i, at.n, clip?.job_id]);

  // The clock: a clip's own time while it plays, or real time on a card.
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let id = requestAnimationFrame(function tick(ms) {
      const { i, t, n } = now.current;
      const v = clip && videos.current.get(clip.job_id);
      const step = Math.min(0.25, Math.max(0, (ms - last) / 1000));
      last = ms;
      const next = v && clip ? Math.max(0, v.currentTime - clip.trim_start_s) : t + step;
      if (next >= shots[i]!.length_s - 0.01 || v?.ended) {
        if (i + 1 < shots.length) onAt({ i: i + 1, t: 0, n: n + 1 });
        else {
          setPlaying(false);
          onAt({ i, t: shots[i]!.length_s, n });
        }
        return;
      }
      if (next !== t) onAt({ i, t: next, n });
      id = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(id);
  }, [playing, at.i, at.n, clip, shots, onAt]);

  const seek = (s: number) => {
    let i = starts.findLastIndex((x) => x <= s + 1e-6);
    if (i < 0) i = 0;
    onAt({ i, t: Math.min(s - starts[i]!, shots[i]!.length_s), n: at.n + 1 });
  };
  const toggle = () => {
    const atEnd = at.i === shots.length - 1 && at.t >= shot.length_s - 0.05;
    if (!playing && atEnd) onAt({ i: 0, t: 0, n: at.n + 1 });
    setPlaying(!playing);
  };
  const time = (starts[at.i] ?? 0) + at.t;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div
        className="relative mx-auto w-full overflow-hidden rounded-lg bg-black"
        style={{ aspectRatio: RATIO[frame], maxWidth: `calc(58vh * ${RATIO[frame]})` }}
      >
        {loaded.map((c) => (
          <video
            key={c.job_id}
            ref={(v) => {
              if (v) videos.current.set(c.job_id, v);
              else videos.current.delete(c.job_id);
            }}
            src={c.url}
            preload="auto"
            playsInline
            data-no-zoom
            onLoadedMetadata={(e) => {
              const mine = c.job_id === clip?.job_id;
              e.currentTarget.currentTime = c.trim_start_s + (mine ? now.current.t : 0);
            }}
            onError={() => setBroken((b) => [...b, c.job_id])}
            aria-label={c.job_id === clip?.job_id ? `${shot.code}, ${shot.title}` : undefined}
            aria-hidden={c.job_id !== clip?.job_id}
            className={`absolute inset-0 h-full w-full object-contain ${c.job_id === clip?.job_id ? '' : 'invisible'}`}
          />
        ))}
        {!clip && <TitleCard shot={shot} broken={!!shot.clip} />}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" className={`${btnPrimary} w-24`} onClick={toggle}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range"
          aria-label="Place in the film"
          aria-valuetext={`${clock(time)} of ${clock(total)}, ${shot.code}`}
          min={0}
          max={total}
          step={0.05}
          value={time}
          onChange={(e) => seek(Number(e.target.value))}
          className="h-11 min-w-40 flex-1 accent-accent"
        />
        <span className="text-sm text-muted tabular-nums">
          {clock(time)} / {clock(total)}
        </span>
      </div>
    </div>
  );
}

function TitleCard({ shot, broken }: { shot: FilmShot; broken: boolean }) {
  return (
    <div className="absolute inset-0 flex flex-col justify-center gap-3 overflow-hidden bg-[#14161c] px-[7%] py-[4%]">
      <p className="m-0 text-sm font-medium text-accent">
        {shot.code} · {broken ? 'This clip can’t be played' : 'Not rendered yet'}
      </p>
      <p className="m-0 text-3xl leading-tight font-medium text-ink">{shot.title}</p>
      <p className="m-0 line-clamp-5 max-w-[70ch] text-[15px] leading-relaxed text-[#cfd3e5]">
        {shot.description}
      </p>
    </div>
  );
}
