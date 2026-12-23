import {
  FILM_FPS,
  JOIN_CLIP_S,
  JOIN_FRAMES,
  type Shot,
  type ShotRender,
  type ShotSeam,
} from '@studio/shared';
import { btnQuiet } from './ui';

const SHARED_S = JOIN_FRAMES / FILM_FPS;
const SHARED = {
  joined:
    'bg-[#2b2d3d] text-ink bg-[repeating-linear-gradient(135deg,rgb(181_171_252/0.55)_0_4px,transparent_4px_8px)]',
  stale:
    'bg-[#2b2d3d] text-ink bg-[repeating-linear-gradient(135deg,rgb(240_176_138/0.6)_0_4px,transparent_4px_8px)]',
  ready: 'border-2 border-dashed border-accent text-accent',
  waiting: 'border-2 border-dashed border-warn text-warn',
};

/** Which join is playing in the player, and how far it is. */
export type Playing = { url: string; time: number };

type Bar = { key: string; seconds: number; text: string; look: string; gap?: boolean };

/** The open shot and the ones beside it to scale, with the frames that two takes share. */
export function JoinTimeline({
  shots,
  shot,
  view,
  playing,
  onPlay,
}: {
  shots: Shot[];
  shot: Shot;
  view: ShotRender;
  playing: Playing | null;
  onPlay: (url: string) => void;
}) {
  const { before, after } = view;
  if (!before && !after) return null;
  const i = shots.findIndex((s) => s.id === shot.id);
  const [prev, next] = [shots[i - 1], shots[i + 1]];
  const bars: Bar[] = [];
  /** Where each join's clip changes from one take to the other, in seconds from the left. */
  const turns = new Map<string, number>();
  let total = 0;
  const add = (b: Bar) => {
    bars.push(b);
    total += b.seconds;
  };
  const shared = (s: ShotSeam, continues: boolean) => {
    if (s.state === 'cut') return;
    // The film keeps the copy in the take that was there first.
    const start = total;
    add({
      ...{ key: `${s.shot_id}-shared`, seconds: SHARED_S, text: `${JOIN_FRAMES} fr` },
      look: SHARED[s.state],
    });
    if (s.clip_url) turns.set(s.clip_url, continues ? total : start);
  };
  const joinedTo = (s: ShotSeam | null) => !!s && s.state !== 'cut';
  /** Is this join's shared part the end of the earlier take? */
  const startContinues = !before?.theirs;
  const endContinues = !!after?.theirs;
  const bar = (s: Shot, made: boolean, own: boolean, less: number, gap: boolean) =>
    add({
      ...{ key: s.id, seconds: Math.max(0.5, s.duration_s - less), gap },
      text: made ? s.code : `${s.code}, not rendered`,
      look: made
        ? own
          ? 'bg-accent text-ground'
          : 'bg-[#75798c] text-ground'
        : `border border-dashed border-[#595d6c] text-muted ${own ? 'bg-[#423a6a]/60' : ''}`,
    });
  if (prev && before) {
    bar(prev, !!before.take, false, joinedTo(before) && startContinues ? SHARED_S : 0, false);
    shared(before, startContinues);
  }
  const less =
    (joinedTo(before) && !startContinues ? SHARED_S : 0) +
    (joinedTo(after) && endContinues ? SHARED_S : 0);
  bar(shot, !!view.take, true, less, !!before && !joinedTo(before));
  if (next && after) {
    shared(after, endContinues);
    bar(
      next,
      !!after.take,
      false,
      joinedTo(after) && !endContinues ? SHARED_S : 0,
      !joinedTo(after),
    );
  }

  const turn = playing && turns.get(playing.url);
  const at = turn != null && playing ? ((turn - JOIN_CLIP_S + playing.time) / total) * 100 : null;
  const joins = [before, after].filter((s) => s?.clip_url);
  const any = joinedTo(before) || joinedTo(after);

  return (
    <section aria-labelledby="takes-meet" className="flex flex-col gap-2 border-t border-line pt-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 id="takes-meet" className="m-0 text-sm font-medium">
          How the takes meet
        </h3>
        <div className="flex flex-wrap gap-2">
          {(joins.length ? joins : [null]).map((s) => (
            <button
              key={s?.shot_id ?? 'none'}
              type="button"
              className={`${btnQuiet} min-h-9! text-[13px]! disabled:opacity-45`}
              disabled={!s || !!view.job?.busy}
              onClick={() => s && onPlay(s.clip_url!)}
            >
              {s && playing?.url === s.clip_url
                ? 'Playing the join'
                : joins.length > 1
                  ? `Play the join with ${s!.code}`
                  : 'Play across the join'}
            </button>
          ))}
        </div>
      </div>
      <div className="relative flex h-7" aria-hidden="true">
        {bars.map((b) => (
          <div
            key={b.key}
            style={{ flex: `${b.seconds} 1 0` }}
            className={`box-border flex min-w-0 items-center justify-center overflow-hidden text-[11px] whitespace-nowrap ${b.look} ${b.gap ? 'ml-1.5' : ''}`}
          >
            {b.text}
          </div>
        ))}
        {at !== null && (
          <span
            className="absolute -inset-y-1 w-0.5 bg-ink"
            style={{ left: `${Math.min(100, Math.max(0, at))}%` }}
          />
        )}
      </div>
      <div className="flex justify-between gap-3 text-xs text-muted">
        {[prev, shot, next].map(
          (s) =>
            s && (
              <span key={s.id}>
                {s.code}, {s.duration_s} s
              </span>
            ),
        )}
      </div>
      <p className="m-0 text-[13px] text-muted">
        {any
          ? `The ${JOIN_FRAMES} frames are the same in both takes. The film keeps one copy, so the shots run on without a cut.`
          : `A cut between each shot.${prev ? ` Choose Carry on to make ${shot.code} continue ${prev.code}’s take.` : ''}`}
      </p>
    </section>
  );
}
