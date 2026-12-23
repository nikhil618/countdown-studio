import type { Shot } from '@studio/shared';

const LOOK = {
  joined: 'bg-accent',
  ready: 'border-2 border-accent bg-ground',
  waiting: 'border-2 border-warn bg-ground',
  stale: 'bg-warn',
};

const SAYS = {
  joined: 'One take',
  ready: 'To render',
  waiting: 'Waiting',
  stale: 'Out of date',
};
const says = (join: Shot['join']) => (join ? SAYS[join.state] : 'Cut');

/** The link between two frames that play as one take: filled once their takes fit together. */
export function JoinMark({ join, className = '' }: { join: Shot['join']; className?: string }) {
  return join ? (
    <span
      aria-hidden="true"
      title={join.note}
      className={`box-border block h-2.5 rounded-full ${LOOK[join.state]} ${className}`}
    />
  ) : null;
}

/** The open shot between its neighbours, with a link where there is no cut. */
export function JoinPicture({ prev, shot, next }: { prev?: Shot; shot: Shot; next?: Shot }) {
  const frame = (s: Shot) => (
    <span
      className={`flex h-11 min-w-0 flex-1 items-center justify-center rounded text-[13px] ${
        s.id === shot.id
          ? 'bg-accent/25 text-ink shadow-[0_0_0_2px_#b5abfc]'
          : 'border border-muted/50 text-muted'
      }`}
    >
      {s.code}
    </span>
  );
  const seam = (join: Shot['join']) => (
    <span className="relative flex w-16 flex-none flex-col items-center justify-center gap-0.5 text-[11px] text-muted">
      {join ? (
        <JoinMark join={join} className="absolute inset-x-[-8px] top-[17px]" />
      ) : (
        <span className="h-5 border-l-2 border-dashed border-muted/60" />
      )}
      <span className={join ? 'pt-8' : ''}>{says(join)}</span>
    </span>
  );
  const pair = (a: Shot, b: Shot) => `${a.code} to ${b.code}: ${says(b.join)}`;
  return (
    <div
      role="img"
      aria-label={[prev && pair(prev, shot), next && pair(shot, next)].filter(Boolean).join(', ')}
      className="flex max-w-[520px] items-center"
    >
      {prev && frame(prev)}
      {prev && seam(shot.join)}
      {frame(shot)}
      {next && seam(next.join)}
      {next && frame(next)}
    </div>
  );
}
