import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { FILM_FPS, type Shot } from '@studio/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { jobs } from '../db/schema.js';
import { attachmentBlock, attachmentStore } from '../lib/attachments.js';
import { saveFrame } from '../render/ffmpeg.js';
import { heldTakes, joinedSides } from '../store/joins.js';

type Picture = ReturnType<typeof attachmentBlock>;

/**
 * What the prompt writer needs when a shot is one take with a neighbour: how the shared frames
 * bind its opening or ending, what the neighbour's prompt says, and frames of the take it joins.
 */
export async function joinBrief(
  db: Db,
  shot: Shot,
): Promise<{ text: string; pictures: Picture[] } | undefined> {
  const { after, before } = joinedSides(db, shot);
  if (!after && !before) return undefined;
  let held: ReturnType<typeof heldTakes>;
  try {
    held = heldTakes(db, shot);
  } catch {
    // No take to look at yet: the neighbour's words have to do.
  }
  const pictures: Picture[] = [];
  const about = (s: Shot) =>
    `${s.code}, ${s.title}: ${s.description}${s.prompt_sections?.description ? `\nIts prompt says: ${s.prompt_sections.description}` : ''}`;
  const text = [
    'This shot is part of one unbroken camera take. These rules come before the usual ones for the opening frame.',
  ];
  if (after) {
    const h = held?.joins.after;
    if (h)
      pictures.push(
        ...(await frames(
          db,
          h.job_id,
          [-h.drop - 1 - FILM_FPS, -h.drop - 1],
          [`one second before ${shot.code} takes over`, `the frame ${shot.code} carries on from`],
        )),
      );
    text.push(
      `It carries on from ${about(after)}

- Its first second is the end of ${after.code}, already filmed and locked. Open [Shot 1] on exactly that view: the same shot size, angle, lens, place in the frame and light${h ? ', as in the pictures' : ''}. Say how the camera was moving there and that it keeps moving the same way.
- For the first two seconds only small things move, like rain, breath or cloth. Then this shot's own action begins, seen by the same camera.
- That view is where ${after.code} stops, not where it began. ${h ? 'Name only parts of the place that the pictures show: H3 cuts to a new view to show anything else you name.' : 'Leave out parts of the place its words name for the start.'}
- The whole shot stays in that framing. New people and things come into it; the camera never goes looking for them.
- Never open on a new or wider view, and never introduce the place again. The sounds of ${after.code} keep going from the start.`,
    );
  }
  if (before) {
    const h = held?.joins.before;
    if (h)
      pictures.push(
        ...(await frames(
          db,
          h.job_id,
          [h.skip, h.skip + FILM_FPS],
          [`the frame ${shot.code} has to arrive at`, `one second later in ${before.code}`],
        )),
      );
    text.push(
      `It runs into ${about(before)}

- Its last second is the start of ${before.code}, already filmed and locked. End [Shot 1] on exactly that view: the same shot size, angle, lens, place in the frame, light and sounds${h ? ', as in the pictures' : ''}.
- Bring everyone and the camera to those places by smooth, continuous movement, there at least a second before the end. This takes the place of the held pose at the end.
- Start from a view the camera can reach that way in one move.`,
    );
  }
  return { text: text.join('\n\n'), pictures };
}

/** Frames of a take as pictures for the model. Negative numbers count from the clip's end. */
async function frames(db: Db, jobId: string, at: number[], names: string[]): Promise<Picture[]> {
  const store = attachmentStore();
  const take = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
  const clip = take?.outputs.find((o) => o.mime.startsWith('video/'));
  if (!store || !clip) return [];
  const out: Picture[] = [];
  try {
    const file = store.pathOf(clip.sha256);
    for (const [i, n] of at.entries()) {
      const to = path.join(os.tmpdir(), `studio-frame-${randomBytes(6).toString('hex')}.jpg`);
      try {
        await saveFrame(file, n, to, 960);
        const { sha256 } = await store.put(Readable.from([await readFile(to)]));
        out.push(attachmentBlock({ sha256, name: names[i]!, mime: 'image/jpeg' }));
      } finally {
        await rm(to, { force: true });
      }
    }
  } catch {
    // An unreadable clip only costs the writer its pictures.
  }
  return out;
}
