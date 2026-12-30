import { isShotPurpose } from '@studio/shared';
import { useId } from 'react';
import type { AssetKind, QueueCounts } from '@studio/shared';

export const KIND_LABEL: Record<AssetKind, string> = {
  character: 'Characters',
  costume: 'Costumes',
  scene: 'Places',
  prop: 'Props',
  layout: 'Layouts',
  voice: 'Voices',
  music: 'Music',
};
export const KIND_ONE: Record<AssetKind, string> = {
  character: 'Character',
  costume: 'Costume',
  scene: 'Place',
  prop: 'Prop',
  layout: 'Layout',
  voice: 'Voice',
  music: 'Music',
};

export const btn =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 text-sm font-medium no-underline disabled:cursor-default disabled:opacity-45';
export const btnPrimary = `${btn} bg-accent text-ground! hover:brightness-110`;
export const btnQuiet = `${btn} border border-line bg-transparent text-ink! hover:bg-white/5`;
export const field =
  'w-full rounded-lg border border-line bg-[#1e2032] px-3 py-2 text-[15px] text-ink placeholder:text-faint';
export const label = 'flex flex-col gap-2 text-[13px] text-muted';

export function Chip({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`min-h-9 rounded-full border px-3 text-sm ${on ? 'border-accent bg-accent/15 text-ink' : 'border-line text-muted hover:text-ink'}`}
    >
      {children}
    </button>
  );
}

export function VoiceIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 24" className="h-8 w-16 text-accent">
      {[4, 10, 16, 22, 28, 34, 40].map((x, i) => (
        <rect
          key={x}
          x={x}
          y={12 - [4, 8, 11, 6, 10, 5, 3][i]!}
          width="3"
          rx="1.5"
          height={[4, 8, 11, 6, 10, 5, 3][i]! * 2}
          fill="currentColor"
        />
      ))}
    </svg>
  );
}

export function MusicIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-9 w-9 text-accent">
      <path
        d="M9 18.5a2.5 2.5 0 1 1-2.5-2.5c.53 0 1.02.16 1.43.45V5.6l11-2.2v12.1a2.5 2.5 0 1 1-2.5-2.5c.53 0 1.02.16 1.43.45V7.1L9 8.6v9.9Z"
        fill="currentColor"
      />
    </svg>
  );
}

type StripShot = {
  id: string;
  code: string;
  title: string;
  part: string;
  duration_s: number;
  status: string;
};

/** Shots in a row that belong to the same part, together. */
export function byPart<S extends { part: string }>(shots: S[]) {
  const out: { name: string; shots: S[] }[] = [];
  for (const s of shots) {
    const last = out.at(-1);
    if (last && last.name === s.part) last.shots.push(s);
    else out.push({ name: s.part, shots: [s] });
  }
  return out;
}

/** The most blocks that still read as blocks, and fit, in a project card. */
const MAX_FRAMES = 40;
/** With more shots than that, the strip shows parts instead of single shots. */
export const stripShowsParts = (shots: unknown[]) => shots.length > MAX_FRAMES;

/**
 * Shots as frames sized by duration: filled when rendered, outlined while planned. A long film
 * gets one block for each part instead, filled as far as its shots are rendered.
 */
export function Filmstrip({ shots, height = 'h-10' }: { shots: StripShot[]; height?: string }) {
  if (shots.length === 0)
    return <div className={`${height} rounded-md border border-dashed border-line`} />;
  const parts = stripShowsParts(shots) ? byPart(shots) : null;
  // Too many parts as well: the whole film as one block.
  const blocks = parts && (parts.length > MAX_FRAMES ? [{ name: 'Whole film', shots }] : parts);
  const seconds = (list: StripShot[]) => list.reduce((a, s) => a + s.duration_s, 0);
  return (
    <div className={`flex ${height} gap-1`}>
      {blocks
        ? blocks.map((b, i) => {
            const done = b.shots.filter((s) => s.status === 'succeeded');
            const n = b.shots.length;
            return (
              <span
                key={i}
                title={`${b.name || 'No part'}: ${n} shot${n === 1 ? '' : 's'}, ${done.length} rendered`}
                style={{ flex: `${seconds(b.shots)} 1 0` }}
                className="min-w-0 overflow-hidden rounded-sm border border-muted/50"
              >
                <span
                  className="block h-full bg-accent/70"
                  style={{ width: `${(seconds(done) / seconds(b.shots)) * 100}%` }}
                />
              </span>
            );
          })
        : shots.map((s) => (
            <span
              key={s.id}
              title={`${s.code}, ${s.title}`}
              style={{ flex: `${s.duration_s} 1 0` }}
              className={`rounded-sm ${s.status === 'succeeded' ? 'bg-accent/70' : 'border border-muted/50'}`}
            />
          ))}
    </div>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="m-0 text-sm text-warn">
      {error instanceof Error ? error.message : String(error)}
    </p>
  );
}

export const PURPOSE_LABEL = {
  shot_video: 'Shot video',
  shot_action: 'Action shots',
  character: 'Character',
  character_views: 'Character views',
  scene_views: 'Scene views',
  prop_views: 'Prop views',
  scene: 'Scene',
  prop: 'Prop',
  storyboard: 'Storyboard panel',
  music: 'Music',
} as const;

export const select =
  'min-h-11 w-full rounded-lg border border-[#75798c] bg-[#232532] px-2.5 text-sm text-ink disabled:opacity-70';
export const input =
  'min-h-11 w-full rounded-lg border border-[#75798c] bg-ground px-3.5 text-[15px] text-ink placeholder:text-faint disabled:opacity-60';
export const mono = 'font-mono text-[13px]';

/** An indeterminate progress line, for work running on a pod. */
export function Working() {
  return (
    <div className="relative h-[3px] overflow-hidden rounded-sm bg-surface">
      <div className="absolute inset-y-0 left-0 w-[30%] animate-[sweep_1.8s_ease-in-out_infinite] rounded-sm bg-accent motion-reduce:w-full motion-reduce:animate-none motion-reduce:opacity-50" />
    </div>
  );
}
export const btnLink = `${btn} border border-transparent bg-transparent text-accent! hover:bg-white/5`;

/** A small count, such as jobs waiting for a pod. */
export function Badge({ n, label }: { n: number; label: string }) {
  return (
    <span
      aria-label={`${n} ${label}`}
      className="inline-flex min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-[12px] leading-5 font-semibold text-ground"
    >
      {n > 99 ? '99+' : n}
    </span>
  );
}

/** Jobs on a pod now plus those waiting for one. Steps held for your approval don't count. */
export function QueueBadge({ counts }: { counts?: QueueCounts }) {
  const n = counts ? counts.sending + counts.waiting : 0;
  return n > 0 ? <Badge n={n} label="rendering or waiting" /> : null;
}

export const MINIMAX_NOTE =
  'MiniMax H3: what you can do with these videos is set by your MiniMax H3 license. Check its terms before publishing, for example on a monetised YouTube channel.';

/**
 * A small ⓘ that shows a note on hover or keyboard focus. With `inRow` the note lines up with the
 * nearest `relative` parent instead of the icon, so near a screen edge it can't widen the page
 * (even a hidden note counts towards the page's width).
 */
export function InfoTip({ text, label, inRow }: { text: string; label: string; inRow?: boolean }) {
  const id = useId();
  return (
    <span className={`group inline-flex align-middle ${inRow ? '' : 'relative'}`}>
      <button
        type="button"
        aria-label={label}
        aria-describedby={id}
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[13px] text-muted hover:text-white focus-visible:text-white"
      >
        ⓘ
      </button>
      <span
        id={id}
        role="tooltip"
        className={`pointer-events-none invisible absolute left-0 z-20 w-[280px] ${inRow ? 'top-full max-w-full' : 'top-7'} rounded-md bg-[#2b2d3d] px-3 py-2 text-left text-[13px] leading-snug font-normal text-[#e7e9f3] opacity-0 shadow-[0_0_0_1px_#595d6c,0_8px_24px_rgba(0,0,0,0.5)] group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100`}
      >
        {text}
      </span>
    </span>
  );
}

/** The licence note for shot video workflows; nothing for other purposes. */
export function PurposeNote({ purpose, inRow }: { purpose: string; inRow?: boolean }) {
  return isShotPurpose(purpose) ? (
    <InfoTip
      text={MINIMAX_NOTE}
      label={
        purpose === 'shot_action' ? 'Licence note for action shots' : 'Licence note for shot video'
      }
      inRow={inRow}
    />
  ) : null;
}
