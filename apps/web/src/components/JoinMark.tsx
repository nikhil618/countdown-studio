import type { Shot } from '@studio/shared';

const LOOK = {
  joined: 'bg-accent',
  ready: 'border-2 border-accent bg-ground',
  waiting: 'border-2 border-warn bg-ground',
  stale: 'bg-warn',
};

/** The link between two frames that play as one take: filled once their takes fit together. */
export function JoinMark({
  join,
  className = '',
}: {
  join: Pick<NonNullable<Shot['join']>, 'state' | 'note'> | null;
  className?: string;
}) {
  return join ? (
    <span
      aria-hidden="true"
      title={join.note}
      className={`box-border block h-2.5 rounded-full ${LOOK[join.state]} ${className}`}
    />
  ) : null;
}
