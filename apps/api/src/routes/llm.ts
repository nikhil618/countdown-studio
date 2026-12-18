import Anthropic from '@anthropic-ai/sdk';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ActivatePromptBody,
  PatchLlmSettings,
  PreviewPromptBody,
  PromptPurpose,
  SavePromptBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { parse } from '../lib/http.js';
import {
  LlmNotConfigured,
  getLlmSettings,
  llmSettingsView,
  setLlmSettings,
  type ClientFactory,
} from '../llm/settings.js';
import {
  activatePrompt,
  buildVars,
  fill,
  getPrompt,
  listPrompts,
  resolvePrompt,
  savePrompt,
} from '../store/prompts.js';

const P = z.object({ purpose: PromptPurpose });
const Q = z.object({ project_id: z.string().optional() });

export async function llmRoutes(app: FastifyInstance, opts: { db: Db; llm: ClientFactory }) {
  const { db } = opts;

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
        message = 'Could not reach the Anthropic API.';
      return { ok: false, model: s.model, message };
    }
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
}
