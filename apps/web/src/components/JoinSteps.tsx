import { FILM_FPS, JOIN_CLIP_S } from '@studio/shared';
import { btnQuiet } from './ui';

/** The first frame of the second take. */
const JOIN_AT = JOIN_CLIP_S * FILM_FPS;
const button = `${btnQuiet} min-h-9! text-[13px]!`;

/** Where a frame is, counted from the join: the last one before it is 1 before. */
const place = (frame: number) => {
  const n = frame < JOIN_AT ? JOIN_AT - frame : frame - JOIN_AT + 1;
  return `${n === 1 ? (frame < JOIN_AT ? 'Last frame' : 'First frame') : `${n} frames`} ${frame < JOIN_AT ? 'before' : 'after'} the join`;
};

/** Loops the clip of a join, and steps through it a frame at a time. */
export function JoinSteps({
  time,
  loop,
  onSeek,
  onLoop,
  onClose,
}: {
  time: number;
  loop: boolean;
  /** Stops at this second. */
  onSeek: (s: number) => void;
  onLoop: (on: boolean) => void;
  onClose: () => void;
}) {
  // A seek lands in the middle of a frame, so rounding can't show the one beside it.
  const frame = Math.floor(time * FILM_FPS + 0.01);
  const show = (to: number) => onSeek((Math.max(0, to) + 0.5) / FILM_FPS);
  return (
    <div
      role="group"
      aria-label="Look closely at the join"
      className="flex flex-wrap items-center gap-2 text-[13px]"
    >
      <button type="button" className={button} onClick={() => show(frame - 1)}>
        Frame back
      </button>
      <button type="button" className={button} onClick={() => show(frame + 1)}>
        Frame forward
      </button>
      <button
        type="button"
        className={button}
        onClick={() => show(frame === JOIN_AT - 1 ? JOIN_AT : JOIN_AT - 1)}
      >
        Switch across the join
      </button>
      <label className="flex min-h-9 cursor-pointer items-center gap-2">
        <input
          type="checkbox"
          checked={loop}
          onChange={(e) => onLoop(e.target.checked)}
          className="h-[18px] w-[18px] accent-accent"
        />
        Loop
      </label>
      <button type="button" className={button} onClick={onClose}>
        Close
      </button>
      <span className="text-muted">{place(frame)}</span>
    </div>
  );
}
