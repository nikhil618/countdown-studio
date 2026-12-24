import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MakeBlockoutBody, SetGuideBody, type BlockoutPlay } from '@studio/shared';
import type { BlockoutMaker } from '../blockout/maker.js';
import { drawSize } from '../blockout/write.js';
import type { Db } from '../db/index.js';
import { badRequest, parse } from '../lib/http.js';
import { blockoutRow, setGuide, shotBlockouts } from '../store/blockouts.js';

const Id = z.object({ id: z.string() });

/** Blockouts of a shot. Every answer is the shot's whole list, so the page shows one state. */
export async function blockoutRoutes(
  app: FastifyInstance,
  { db, blockouts }: { db: Db; blockouts: BlockoutMaker },
) {
  app.get('/shots/:id/blockouts', async (req) => shotBlockouts(db, parse(Id, req.params).id));
  /** Describes a new version. The model writes it and the studio draws it in the background. */
  app.post('/shots/:id/blockouts', async (req, reply) => {
    const { id } = parse(Id, req.params);
    blockouts.make(id, parse(MakeBlockoutBody, req.body));
    return reply.status(202).send(shotBlockouts(db, id));
  });
  /** Turns a version on as the guide for the shot's renders, or none. */
  app.put('/shots/:id/guide', async (req) =>
    setGuide(db, parse(Id, req.params).id, parse(SetGuideBody, req.body).blockout_id),
  );
  /** Draws a version again at the length its shot has now. */
  app.post('/blockouts/:id/fit', async (req, reply) => {
    const row = blockouts.fit(parse(Id, req.params).id);
    return reply.status(202).send(shotBlockouts(db, row.shotId));
  });
  /** The scene itself, so the page can play it live and look around in it. */
  app.get('/blockouts/:id/scene', async (req): Promise<BlockoutPlay> => {
    const row = blockoutRow(db, parse(Id, req.params).id);
    if (!row.scene)
      throw badRequest({ code: 'NO_SCENE', message: 'This one has no scene. Make a new one.' });
    return { scene: row.scene, duration_s: row.durationS, ...drawSize(row.frameShape) };
  });
  app.post('/blockouts/:id/cancel', async (req) => {
    const row = blockouts.cancel(parse(Id, req.params).id);
    await blockouts.settled(row.id);
    return shotBlockouts(db, row.shotId);
  });
}
