import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { cardOrNull, type SceneCard, type ShotCard } from '@studio/shared';
import type { Db } from '../db/index.js';
import { sceneCards } from '../db/schema.js';
import { now } from '../lib/http.js';

const at = (projectId: string, part: string) =>
  and(eq(sceneCards.projectId, projectId), eq(sceneCards.part, part));

/** The scene cards of a project, by part. */
export function sceneCardsOf(db: Db, projectId: string): Map<string, SceneCard> {
  const rows = db.select().from(sceneCards).where(eq(sceneCards.projectId, projectId)).all();
  return new Map(rows.map((r) => [r.part, r.card]));
}

export const sceneCard = (db: Db, projectId: string, part: string): SceneCard | null =>
  db.select().from(sceneCards).where(at(projectId, part)).get()?.card ?? null;

/** Saves a scene's card. An empty one is taken away. */
export function saveSceneCard(db: Db, projectId: string, part: string, card: SceneCard | null) {
  const kept = cardOrNull(card);
  if (!kept) {
    db.delete(sceneCards).where(at(projectId, part)).run();
    return;
  }
  const set = { card: kept, updatedAt: now() };
  db.insert(sceneCards)
    .values({ projectId, part, ...set })
    .onConflictDoUpdate({ target: [sceneCards.projectId, sceneCards.part], set })
    .run();
}

/** Stands for the cards a prompt is written from, so a later change to them shows. */
export function cardsMark(db: Db, projectId: string, part: string, card: ShotCard | null) {
  const scene = sceneCard(db, projectId, part);
  if (!scene && !card) return null;
  return createHash('sha256')
    .update(JSON.stringify([scene, card]))
    .digest('hex');
}
