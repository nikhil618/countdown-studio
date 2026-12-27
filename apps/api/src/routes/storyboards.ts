import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  BuildMessageBody,
  PanelNumber,
  PickPanelBody,
  RetakePanelBody,
  UseStoryboardBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import type { BlobStore } from '../lib/blobs.js';
import { conflict, parse } from '../lib/http.js';
import { mergeStoryboard, drawOnePanel } from '../llm/storyboard.js';
import { boardChat, boardChatBusy, boardMessage } from '../llm/storyboardchat.js';
import type { ClientFactory } from '../llm/settings.js';
import {
  allStoryboards,
  deleteStoryboards,
  pickPanel,
  shotStoryboards,
  storyboardRow,
  useStoryboard,
} from '../store/storyboards.js';

const Id = z.object({ id: z.string() });
const Panel = Id.extend({ n: PanelNumber });

/** Storyboards of a shot. Every other answer is the shot's whole list, so the page shows one state. */
export async function storyboardRoutes(
  app: FastifyInstance,
  o: { db: Db; blobs: BlobStore; llm: ClientFactory; kick: () => void },
) {
  const { db, blobs, kick } = o;
  /** The Library's list, across projects. */
  app.get('/storyboards', async () => allStoryboards(db));
  app.get('/shots/:id/storyboards', async (req) => shotStoryboards(db, parse(Id, req.params).id));
  /** Chooses the merged storyboard the shot follows, or none, and whether it goes to H3. */
  app.put('/shots/:id/storyboard', async (req) =>
    useStoryboard(db, parse(Id, req.params).id, parse(UseStoryboardBody, req.body)),
  );
  /** The chat where the storyboard is planned and drawn. */
  app.get('/shots/:id/storyboard-chat', async (req) => boardChat(db, parse(Id, req.params).id));
  app.post('/shots/:id/storyboard-chat', async (req) => {
    const b = parse(BuildMessageBody, req.body);
    return boardMessage(o, parse(Id, req.params).id, b.text, b.attachments);
  });
  /** Draws one panel, for the first time or again. */
  app.post('/storyboards/:id/panels/:n/retake', async (req) => {
    const { id, n } = parse(Panel, req.params);
    await drawOnePanel(db, id, n, parse(RetakePanelBody, req.body ?? {}).view);
    kick();
    return shotStoryboards(db, storyboardRow(db, id).shotId);
  });
  /** Chooses which take of a panel goes in the storyboard. */
  app.put('/storyboards/:id/panels/:n/pick', async (req) => {
    const { id, n } = parse(Panel, req.params);
    return pickPanel(db, id, n, parse(PickPanelBody, req.body).job_id);
  });
  /** Deletes one storyboard for good; the chat and the shot's other ones stay. */
  app.delete('/storyboards/:id', async (req) => {
    const r = storyboardRow(db, parse(Id, req.params).id);
    if (boardChatBusy(r.shotId))
      throw conflict({ code: 'CHAT_BUSY', message: 'Still answering. Try again in a moment.' });
    deleteStoryboards(db, r.shotId, [r]);
    return shotStoryboards(db, r.shotId);
  });
  /** Merges the picked panels into one picture. */
  app.post('/storyboards/:id/merge', async (req) =>
    mergeStoryboard(db, blobs, parse(Id, req.params).id),
  );
}
