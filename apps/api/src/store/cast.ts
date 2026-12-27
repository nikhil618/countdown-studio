import { missingCast, type Shot } from '@studio/shared';
import type { Db } from '../db/index.js';
import { joinedSides } from './joins.js';
import { projectAssetList } from './projects.js';

/** Names of the characters a shot's card puts in the frame without a picture for H3 to go by. */
export function castWithoutPicture(db: Db, shot: Shot): string[] {
  if (!shot.card) return [];
  const { after, before } = joinedSides(db, shot);
  const beside = [after, before].filter((s) => !!s);
  return missingCast(shot, projectAssetList(db, shot.project_id), beside).map((a) => a.name);
}
