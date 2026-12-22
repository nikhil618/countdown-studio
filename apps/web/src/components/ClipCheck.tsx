import type { Job } from '@studio/shared';

/** 0:04.7, from seconds. */
const at = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

/** What the check found, in a few words, or null when there is nothing to say. */
export function clipFlags(j: Job): string | null {
  const c = j.clip_check;
  if (!c) return null;
  const n = c.cuts.length;
  return (
    [n > 0 && `${n} cut${n === 1 ? '' : 's'}`, c.bars.length > 0 && 'black bars']
      .filter(Boolean)
      .join(', ') || null
  );
}

/** A short flag for clip lists. */
export function ClipFlag({ job }: { job: Job }) {
  const flags = clipFlags(job);
  return flags ? <span className="text-[13px] text-warn">Has {flags}</span> : null;
}

/** The full result under a take. Each cut is a button that jumps the player to it. */
export function ClipReport({ job, onSeek }: { job: Job; onSeek: (seconds: number) => void }) {
  if (job.kind !== 'shot_video') return null;
  const c = job.clip_check;
  const line = 'm-0 text-[13px]';
  if (!c) return <p className={`${line} text-muted`}>Checking for cuts and black bars.</p>;
  if (c.error)
    return (
      <p className={`${line} text-muted`}>Couldn’t check this clip for cuts and black bars.</p>
    );
  if (!clipFlags(job)) return <p className={`${line} text-muted`}>No cuts or black bars found.</p>;
  return (
    <div className="flex flex-col text-[13px] text-warn">
      {c.cuts.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-1">
          <span>Cuts to another shot at</span>
          {c.cuts.map((s) => (
            <button
              key={s}
              type="button"
              aria-label={`Go to the cut at ${at(s)}`}
              onClick={() => onSeek(s)}
              className="min-h-9 px-1.5 text-warn tabular-nums underline underline-offset-2"
            >
              {at(s)}
            </button>
          ))}
        </div>
      )}
      {c.bars.length > 0 && (
        <p className={line}>
          Black bars: {c.bars.map((b) => `${b.side} ${b.percent}%`).join(', ')} of the frame.
        </p>
      )}
    </div>
  );
}
