import { z } from 'zod';

const text = z.string().trim().max(1500).default('');

/** What holds for a whole scene, so every shot in it agrees. */
export const SceneCard = z.object({
  turn: text,
  people: text,
  camera: text,
  light: text,
  sound: text,
  starts: text,
  ends: text,
});
export type SceneCard = z.infer<typeof SceneCard>;

/** What one shot is for, how it is framed and played, and what it hands to the next. */
export const ShotCard = z.object({
  job: text,
  framing: text,
  action: text,
  starts: text,
  ends: text,
  shows: text,
  hides: text,
  slips: text,
});
export type ShotCard = z.infer<typeof ShotCard>;

type Field<K> = { key: K; label: string; hint: string };

export const SCENE_CARD_FIELDS: readonly Field<keyof SceneCard>[] = [
  { key: 'turn', label: 'What changes', hint: 'What is different when the scene ends' },
  { key: 'people', label: 'Who is where', hint: 'June on the left facing right, Kai on the right' },
  { key: 'camera', label: 'Camera side', hint: 'The side of the room the camera stays on' },
  { key: 'light', label: 'Light', hint: 'Where the light comes from, and what it falls on' },
  { key: 'sound', label: 'Sound', hint: 'The sounds under the whole scene' },
  { key: 'starts', label: 'Starts with', hint: 'Clothes, props and hands as the scene opens' },
  { key: 'ends', label: 'Ends with', hint: 'Clothes, props and hands as the scene closes' },
];

export const SHOT_CARD_FIELDS: readonly Field<keyof ShotCard>[] = [
  { key: 'job', label: 'Its one job', hint: 'What the audience learns or feels here' },
  { key: 'framing', label: 'Framing', hint: 'Shot size, angle, sides of the frame, camera move' },
  { key: 'action', label: 'Action, in order', hint: 'One step after another, lines included' },
  { key: 'starts', label: 'Starts with', hint: 'Who holds what, and where everyone is' },
  { key: 'ends', label: 'Ends with', hint: 'What the next shot picks up from' },
  { key: 'shows', label: 'Shows', hint: 'What the character lets others see' },
  { key: 'hides', label: 'Hides', hint: 'What the character feels and keeps back' },
  { key: 'slips', label: 'Slips', hint: 'The small movement that gives it away' },
];

/** A card with nothing written on it counts as no card. */
export const cardOrNull = <T extends Record<string, string>>(card: T | null | undefined) =>
  card && Object.values(card).some((v) => v.trim()) ? card : null;

/** A card as lines of text, empty fields left out. */
export const cardText = <K extends string>(
  fields: readonly Field<K>[],
  card: Record<K, string>,
): string =>
  fields
    .filter((f) => card[f.key].trim())
    .map((f) => `- ${f.label}: ${card[f.key].trim()}`)
    .join('\n');

export const SetSceneCardBody = z.object({
  part: z.string().trim().max(200),
  /** null clears it. */
  card: SceneCard.nullable(),
});
export type SetSceneCardBody = z.input<typeof SetSceneCardBody>;

export const DraftCardsBody = z.object({
  part: z.string().trim().max(200),
  /** Write over the cards that are there. Left out, only the missing ones are written. */
  replace: z.boolean().default(false),
  /**
   * Rewrites only the cards of these shots, to fit the shots they are one take with. The scene
   * card and every other shot's card stay.
   */
  fit: z.array(z.string()).min(1).max(100).optional(),
});
export type DraftCardsBody = z.input<typeof DraftCardsBody>;

export const DraftCardsResult = z.object({
  /** Codes of the shots that got a card. */
  shots: z.array(z.string()),
  scene: z.boolean(),
  /** What the story has in this scene that no shot shows. */
  left_out: z.array(z.string()),
  /** Shots whose action and lines need a clearly different length, by code. */
  lengths: z.array(z.object({ shot: z.string(), seconds: z.number() })).default([]),
});
export type DraftCardsResult = z.infer<typeof DraftCardsResult>;
