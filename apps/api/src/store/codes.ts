import { asc, inArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { shots } from '../db/schema.js';

type Ordered = { id: string; part: string };

/** Parts in order of first appearance, numbered from 1. */
export function partsOf(list: Ordered[]): { number: number; title: string }[] {
  const out: { number: number; title: string }[] = [];
  for (const s of list)
    if (!out.some((p) => p.title === s.part)) out.push({ number: out.length + 1, title: s.part });
  return out;
}

/** Display codes such as S4-C1 for shots already in project order. */
export function codesFor(list: Ordered[]): Map<string, string> {
  const parts = partsOf(list);
  const counts = new Map<string, number>();
  const codes = new Map<string, string>();
  for (const s of list) {
    const n = (counts.get(s.part) ?? 0) + 1;
    counts.set(s.part, n);
    codes.set(s.id, `S${parts.find((p) => p.title === s.part)!.number}-C${n}`);
  }
  return codes;
}

/** Codes for every shot in the given projects. */
export function shotCodes(db: Db, projectIds: string[]): Map<string, string> {
  if (projectIds.length === 0) return new Map();
  const rows = db
    .select({ id: shots.id, part: shots.part, projectId: shots.projectId })
    .from(shots)
    .where(inArray(shots.projectId, projectIds))
    .orderBy(asc(shots.position))
    .all();
  const out = new Map<string, string>();
  for (const pid of projectIds)
    for (const [k, v] of codesFor(rows.filter((r) => r.projectId === pid))) out.set(k, v);
  return out;
}
