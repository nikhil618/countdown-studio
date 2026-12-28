import Anthropic from '@anthropic-ai/sdk';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AcceptLookBody,
  AcceptProposalBody,
  BuildMessageBody,
  CreateBuildBody,
  PatchBuildBody,
  PatchConversationBody,
  RetryViewBody,
  AddViewBody,
  SaveBuildBody,
  ChatBody,
  ChatScope,
  DraftCardsBody,
  ShotAssistBody,
  WritePromptBody,
  type ChatEvent,
  ActivatePromptBody,
  PatchLlmSettings,
  PreviewPromptBody,
  PROVIDER_LABEL,
  PromptPurpose,
  SavePromptBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { parse } from '../lib/http.js';
import {
  deleteConversation,
  listConversations,
  patchConversation,
} from '../store/conversations.js';
import { getProject } from '../store/projects.js';
import {
  LlmNotConfigured,
  getLlmSettings,
  llmSettingsView,
  setLlmSettings,
  type ClientFactory,
} from '../llm/settings.js';
import {
  chatHistory,
  cancelTurn,
  compactChat,
  currentRun,
  checkChat,
  isRunning,
  startFresh,
  startTurn,
} from '../llm/director.js';
import {
  acceptLook,
  acceptViews,
  addView,
  builderMessage,
  createBuild,
  dropLook,
  getBuild,
  listBuilds,
  patchBuild,
  remakeView,
  removeView,
  resetViews,
  saveBuild,
} from '../llm/builder.js';
import { analyzeStory, assistShot, writeShotPrompt } from '../llm/jobs.js';
import { draftCards } from '../llm/cards.js';
import { clearDebugCalls, listDebugCalls } from '../llm/call.js';
import { acceptProposal, declineProposal, restorePrompt } from '../llm/proposals.js';
import { badRequest, conflict } from '../lib/http.js';
import {
  activatePrompt,
  buildVars,
  fill,
  getPrompt,
  keepPrompt,
  listPrompts,
  resolvePrompt,
  savePrompt,
} from '../store/prompts.js';

const P = z.object({ purpose: PromptPurpose });
const Q = z.object({ project_id: z.string().optional() });

const ProjectId = z.object({ id: z.string() });
const ProposalId = z.object({ id: z.string(), pid: z.string() });

export async function llmRoutes(
  app: FastifyInstance,
  opts: { db: Db; llm: ClientFactory; kick: () => void },
) {
  const { db } = opts;
  const deps = { db, llm: opts.llm, kick: opts.kick };

  app.get('/director/model', async () => llmSettingsView(db));
  app.put('/director/model', async (req) => setLlmSettings(db, parse(PatchLlmSettings, req.body)));
  /** Sends a one-line request to check the key and model. Costs a few tokens. */
  app.post('/director/model/test', async () => {
    const s = getLlmSettings(db);
    try {
      const client = opts.llm(s);
      const res = await client.messages.create({
        model: s.model,
        max_tokens: 256,
        output_config: { effort: 'low' },
        messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
      });
      return { ok: true, model: res.model, message: `${s.model} answered.` };
    } catch (e) {
      let message = (e as Error).message;
      if (e instanceof LlmNotConfigured) message = e.message;
      else if (e instanceof Anthropic.AuthenticationError) message = 'The API key was refused.';
      else if (e instanceof Anthropic.NotFoundError)
        message = `The model ${s.model} was not found.`;
      else if (e instanceof Anthropic.APIConnectionError)
        message = `Could not reach the ${PROVIDER_LABEL[s.provider]} API.`;
      return { ok: false, model: s.model, message };
    }
  });

  /** What was sent to the model while debug mode was on, newest last. */
  app.get('/director/debug', async (req) => {
    const q = parse(
      z.object({
        turn_id: z.string().optional(),
        build_id: z.string().optional(),
        project_id: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(500).default(50),
      }),
      req.query,
    );
    return listDebugCalls(db, q);
  });
  app.delete('/director/debug', async (_req, reply) => {
    clearDebugCalls(db);
    return reply.status(204).send();
  });

  app.get('/prompts', async (req) => listPrompts(db, parse(Q, req.query).project_id));
  app.get('/prompts/:purpose', async (req) =>
    getPrompt(db, parse(P, req.params).purpose, parse(Q, req.query).project_id),
  );
  app.post('/prompts/:purpose/versions', async (req, reply) => {
    const b = parse(SavePromptBody, req.body);
    return reply
      .status(201)
      .send(savePrompt(db, parse(P, req.params).purpose, b.text, b.project_id));
  });
  app.post('/prompts/:purpose/activate', async (req) => {
    const b = parse(ActivatePromptBody, req.body);
    return activatePrompt(db, parse(P, req.params).purpose, b.version, b.project_id);
  });
  /** Back to the built-in. For a project, removes its override so the global choice applies. */
  app.post('/prompts/:purpose/reset', async (req) => {
    const b = parse(Q, req.body);
    return activatePrompt(db, parse(P, req.params).purpose, b.project_id ? null : 0, b.project_id);
  });
  app.post('/prompts/:purpose/keep', async (req) =>
    keepPrompt(db, parse(P, req.params).purpose, parse(Q, req.body).project_id),
  );
  app.post('/prompts/:purpose/preview', async (req) => {
    const purpose = parse(P, req.params).purpose;
    const b = parse(PreviewPromptBody, req.body);
    const text = b.text ?? resolvePrompt(db, purpose, b.project_id).text;
    const { pieces, unknown } = fill(
      text,
      buildVars(db, { projectId: b.project_id, shotId: b.shot_id }),
    );
    return { pieces, unknown };
  });

  // ---------- Director chat ----------

  // `?shot_id=` names a shot's own chat; without it, Whole film.
  type ChatRequest = { params: unknown; query: unknown };
  const chatOf = (req: ChatRequest) => {
    const { id } = parse(ProjectId, req.params);
    return [id, checkChat(db, id, parse(ChatScope, req.query).shot_id)] as const;
  };

  /** Streams a run's events as server-sent events until its turn ends. */
  const pipe = (
    run: NonNullable<ReturnType<typeof currentRun>>,
    reply: import('fastify').FastifyReply,
  ) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const send = (e: ChatEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    let open = true;
    const listener = (e: ChatEvent) => {
      if (!open) return;
      send(e);
      if (e.type === 'done' || e.type === 'error') {
        open = false;
        run.listeners.delete(listener);
        res.end();
      }
    };
    for (const e of run.events) listener(e);
    if (open) run.listeners.add(listener);
    // The response closing (not the request: its body is read already) means the client left.
    res.on('close', () => {
      open = false;
      run.listeners.delete(listener);
    });
  };

  /** Sends a message to the Director. The turn keeps running if the connection drops. */
  app.post('/projects/:id/chat/stream', async (req, reply) => {
    const { id } = parse(ProjectId, req.params);
    const b = parse(ChatBody, req.body);
    if (b.chat === 'shot' && !b.shot_id)
      throw badRequest('A shot chat needs the shot it is about.');
    const run = startTurn(deps, id, b.text, {
      chat: b.chat === 'shot' ? b.shot_id : null,
      shotId: b.shot_id,
      attachments: b.attachments,
    });
    pipe(run, reply);
    return reply;
  });
  /** Reattaches to a running turn; 204 when nothing is running. */
  app.get('/projects/:id/chat/stream', async (req, reply) => {
    const run = currentRun(...chatOf(req));
    if (!run) return reply.status(204).send();
    pipe(run, reply);
    return reply;
  });
  app.get('/projects/:id/chat/history', async (req) => chatHistory(db, ...chatOf(req)));
  app.post('/projects/:id/chat/cancel', async (req) => cancelTurn(parse(ProjectId, req.params).id));
  const idleChat = (req: ChatRequest) => {
    const at = chatOf(req);
    if (isRunning(...at))
      throw conflict({ code: 'CHAT_BUSY', message: 'Wait for the Director to finish.' });
    return at;
  };
  app.post('/projects/:id/chat/compact', async (req) => compactChat(deps, ...idleChat(req)));
  /** The Director stops seeing the chat so far; the messages stay on screen. */
  app.post('/projects/:id/chat/fresh', async (req) => startFresh(db, ...idleChat(req)));
  app.post('/projects/:id/chat/proposals/:pid/accept', async (req) => {
    const p = parse(ProposalId, req.params);
    return acceptProposal(db, p.id, p.pid, parse(AcceptProposalBody, req.body ?? {}));
  });
  app.post('/projects/:id/chat/proposals/:pid/decline', async (req) => {
    const p = parse(ProposalId, req.params);
    return declineProposal(db, p.id, p.pid);
  });
  /** Goes back to the prompt the shot had before this one was saved. */
  app.post('/projects/:id/chat/proposals/:pid/restore', async (req) => {
    const p = parse(ProposalId, req.params);
    return restorePrompt(db, p.id, p.pid);
  });

  // ---------- One-off jobs ----------

  app.post('/projects/:id/story-analysis', async (req) =>
    analyzeStory(deps, parse(ProjectId, req.params).id),
  );
  app.post('/shots/:id/assist', async (req) =>
    assistShot(deps, parse(ProjectId, req.params).id, parse(ShotAssistBody, req.body).request),
  );
  app.post('/shots/:id/write-prompt', async (req) =>
    writeShotPrompt(deps, parse(ProjectId, req.params).id, parse(WritePromptBody, req.body).notes),
  );

  // ---------- Cards ----------

  /** Drafts a scene's cards with the model and saves the ones that are missing. */
  app.post('/projects/:id/draft-cards', async (req) => {
    const b = parse(DraftCardsBody, req.body);
    return draftCards(deps, parse(ProjectId, req.params).id, b.part, b.replace, b.fit);
  });

  // ---------- Conversations ----------

  app.get('/projects/:id/conversations', async (req) => {
    const id = parse(ProjectId, req.params).id;
    getProject(db, id);
    return listConversations(db, id);
  });
  app.patch('/conversations/:key', async (req) =>
    patchConversation(
      db,
      parse(z.object({ key: z.string().max(200) }), req.params).key,
      parse(PatchConversationBody, req.body),
    ),
  );
  /** Deletes a build chat (with its pictures) or the Director chat for good. */
  app.delete('/conversations/:key', async (req) =>
    deleteConversation(db, parse(z.object({ key: z.string().max(200) }), req.params).key),
  );

  // ---------- Asset builder ----------

  const BuildId = z.object({ id: z.string() });
  const ViewId = z.object({ id: z.string(), name: z.string() });
  const BuildsQ = z.object({ project_id: z.string().optional(), asset_id: z.string().optional() });
  app.get('/asset-builds', async (req) => {
    const q = parse(BuildsQ, req.query);
    return listBuilds(db, q.project_id, q.asset_id);
  });
  app.post('/asset-builds', async (req, reply) =>
    reply.status(201).send(createBuild(db, parse(CreateBuildBody, req.body))),
  );
  app.get('/asset-builds/:id', async (req) => getBuild(db, parse(BuildId, req.params).id));
  app.patch('/asset-builds/:id', async (req) =>
    patchBuild(db, parse(BuildId, req.params).id, parse(PatchBuildBody, req.body)),
  );
  app.post('/asset-builds/:id/messages', async (req) => {
    const b = parse(BuildMessageBody, req.body);
    return builderMessage(deps, parse(BuildId, req.params).id, b.text, b.attachments);
  });
  app.post('/asset-builds/:id/look', async (req) =>
    acceptLook(deps, parse(BuildId, req.params).id, parse(AcceptLookBody, req.body).job_id),
  );
  app.delete('/asset-builds/:id/look', async (req) => dropLook(db, parse(BuildId, req.params).id));
  app.post('/asset-builds/:id/views', async (req, reply) =>
    reply
      .status(201)
      .send(addView(deps, parse(BuildId, req.params).id, parse(AddViewBody, req.body))),
  );
  app.post('/asset-builds/:id/views/reset', async (req) =>
    resetViews(deps, parse(BuildId, req.params).id),
  );
  app.delete('/asset-builds/:id/views/:name', async (req) => {
    const p = parse(ViewId, req.params);
    return removeView(db, p.id, p.name);
  });
  app.post('/asset-builds/:id/views/:name/retry', async (req) => {
    const p = parse(ViewId, req.params);
    return remakeView(deps, p.id, p.name, parse(RetryViewBody, req.body).note);
  });
  app.post('/asset-builds/:id/views/:name/accept', async (req) => {
    const p = parse(ViewId, req.params);
    return acceptViews(db, p.id, p.name === 'all' ? 'all' : [p.name]);
  });
  app.post('/asset-builds/:id/save', async (req) => {
    const b = parse(SaveBuildBody, req.body);
    return saveBuild(db, parse(BuildId, req.params).id, b.add_to_project, b.cover);
  });
}
