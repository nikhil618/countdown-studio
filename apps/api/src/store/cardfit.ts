import { createHash } from 'node:crypto';
import { SHOT_CARD_FIELDS, cardText, nameList, takeSides, type Shot } from '@studio/shared';

/**
 * What a shot card was written for: the shots it was one take with, and what the cards of those it
 * is made from said about the moment they share. Shots on the other side of a cut don't count.
 */
export type CardFit = {
  start: string | null;
  end: string | null;
  /** Only for the sides this shot is rendered onto, so two cards never wait for each other. */
  after: string | null;
  before: string | null;
};

type Joined = Pick<Shot, 'id' | 'code' | 'card' | 'join'>;

const edge = (s: Joined | undefined, side: 'starts' | 'ends') => {
  const said = s?.card && [s.card.framing, s.card[side]].map((x) => x.trim());
  return said && said.some(Boolean)
    ? createHash('sha256').update(JSON.stringify(said)).digest('hex')
    : null;
};

export function cardFit(all: Joined[], i: number): CardFit {
  const { prev, next } = takeSides(all, i);
  return {
    start: prev?.id ?? null,
    end: next?.id ?? null,
    after: all[i]?.join?.kind === 'continues' ? edge(prev, 'ends') : null,
    before: next?.join?.kind === 'led_into' ? edge(next, 'starts') : null,
  };
}

/** Why a shot's card no longer fits the shots around it, or null when it does. */
export function cardStale(all: Joined[], i: number, was: CardFit | null): string | null {
  const s = all[i];
  if (!s?.card) return null;
  const now = cardFit(all, i);
  const { prev, next } = takeSides(all, i);
  const joined = [
    now.start !== (was?.start ?? null) && prev?.code,
    now.end !== (was?.end ?? null) && next?.code,
  ].filter((x): x is string => !!x);
  if (joined.length)
    return `This card was written before ${s.code} became one take with ${nameList(joined)}.`;
  if (!was) return null;
  if ((was.start && !now.start) || (was.end && !now.end)) {
    const sides = [was.start && !now.start && 'starts', was.end && !now.end && 'ends'].filter(
      Boolean,
    );
    return `This card was written for one unbroken take, and ${s.code} now ${sides.join(' and ')} on a cut.`;
  }
  const moved = [
    now.after && now.after !== was.after && `how ${prev!.code} ends`,
    now.before && now.before !== was.before && `how ${next!.code} starts`,
  ].filter((x): x is string => !!x);
  return moved.length
    ? `The card for ${moved.join(' and ')} changed after this card was written.`
    : null;
}

/** What a neighbour's card says that the other side of one take needs. The acting stays out. */
export const planText = (s: Pick<Shot, 'card'>) =>
  s.card
    ? cardText(
        SHOT_CARD_FIELDS.filter((f) => ['framing', 'action', 'starts', 'ends'].includes(f.key)),
        s.card,
      )
    : '';
