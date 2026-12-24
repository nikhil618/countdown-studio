import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MakeBlockoutBody, SetGuideBody } from '@studio/shared';
import type { BlockoutMaker } from '../blockout/maker.js';
import type { Db } from '../db/index.js';
import { parse } from '../lib/http.js';
import { setGuide, shotBlockouts } from '../store/blockouts.js';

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
  app.post('/blockouts/:id/cancel', async (req) => {
    const row = blockouts.cancel(parse(Id, req.params).id);
    await blockouts.settled(row.id);
    return shotBlockouts(db, row.shotId);
  });
}
