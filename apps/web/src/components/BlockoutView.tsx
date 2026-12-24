import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Player } from '@studio/blockout/controls';
import type { BlockoutPlay } from '@studio/shared';
import { api } from '../api';
import { Chip, ErrorText, Working, btnQuiet } from './ui';

/** A blockout played live in 3D, through the shot's camera or a free one. */
export default function BlockoutView({ id, name }: { id: string; name: string }) {
  const scene = useQuery({
    queryKey: ['blockout-scene', id],
    queryFn: () => api.blockoutScene(id),
  });
  if (scene.data) return <Live key={scene.dataUpdatedAt} play={scene.data} name={name} />;
  return scene.error ? <ErrorText error={scene.error} /> : <Working />;
}

function Live({ play, name }: { play: BlockoutPlay; name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const player = useRef<Player | null>(null);
  const [free, setFree] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const length = play.duration_s;

  useEffect(() => {
    try {
      player.current = new Player(canvas.current!, play);
    } catch {
      setError(new Error('This browser can’t show 3D. The clips still play.'));
    }
    return () => {
      player.current?.dispose();
      player.current = null;
    };
  }, [play]);
  useEffect(() => player.current?.setLook(free ? 'free' : 'film'), [free]);
  useEffect(() => player.current?.seek(time), [time]);
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let next = requestAnimationFrame(function step(now) {
      const gone = Math.max(0, now - last) / 1000;
      last = now;
      setTime((t) => (t + gone) % length);
      next = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(next);
  }, [playing, length]);

  if (error) return <ErrorText error={error} />;
  return (
    <div className="flex w-full max-w-[760px] flex-col gap-2">
      <canvas
        ref={canvas}
        width={play.w}
        height={play.h}
        role="img"
        aria-label={`${name}, live in 3D`}
        className={`max-h-[44dvh] max-w-full self-start rounded-lg bg-[#262837] ${free ? 'cursor-grab active:cursor-grabbing' : ''}`}
        style={{ aspectRatio: `${play.w} / ${play.h}`, ...(!free && { touchAction: 'auto' }) }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={btnQuiet} onClick={() => setPlaying((p) => !p)}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range"
          aria-label="Time in the shot"
          min={0}
          max={length}
          step={0.01}
          value={time}
          onChange={(e) => {
            setPlaying(false);
            setTime(Number(e.target.value));
          }}
          className="min-w-0 flex-[1_1_160px] accent-accent"
        />
        <span className="w-20 text-right text-[13px] tabular-nums text-muted">
          {time.toFixed(1)} of {length} s
        </span>
      </div>
      <div role="group" aria-label="Camera" className="flex flex-wrap items-center gap-2">
        <Chip on={!free} onClick={() => setFree(false)}>
          Shot camera
        </Chip>
        <Chip on={free} onClick={() => setFree(true)}>
          Free camera
        </Chip>
        {free && (
          <span className="text-[13px] text-muted">
            Drag to turn, scroll to zoom. The orange line is the shot’s camera path.
          </span>
        )}
      </div>
    </div>
  );
}
