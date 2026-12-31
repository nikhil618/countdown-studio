import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { StoryAnalysis, joinPromptSections } from '@studio/shared';
import type { Db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { getProject } from '../store/projects.js';
import { systemPrompt } from '../store/prompts.js';
import { getShot } from '../store/shots.js';
import { callModel, describeLlmError, textOf } from './call.js';
import { getLlmSettings, type ClientFactory } from './settings.js';
import { addVoices } from '../store/voices.js';
import { ToolError, writePromptSections } from './tools.js';

export type Deps = {
  db: Db;
  llm: ClientFactory;
  /** Set when the Director asks for the job, so Stop ends it too. */
  turn?: { turnId?: string | null; signal?: AbortSignal };
};

const schemaOf = (s: z.ZodType) => {
  const j = z.toJSONSchema(s) as Record<string, unknown>;
  delete j.$schema;
  return j;
};

/** Model failures become a 502 with a readable message. */
export async function guard<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e instanceof ToolError)
      throw new HttpError(502, { code: 'LLM_FAILED', message: e.message });
    throw new HttpError(502, { code: 'LLM_FAILED', message: describeLlmError(e) });
  }
}

export async function structured<S extends z.ZodType>(
  deps: Deps,
  o: {
    purpose: 'story_analysis' | 'shot_assist' | 'scene_cards' | 'import_sort';
    projectId?: string;
    shotId?: string;
    request?: string;
    ask: string | Anthropic.Beta.Messages.BetaContentBlockParam[];
    schema: S;
  },
): Promise<z.infer<S>> {
  const sys = systemPrompt(deps.db, o.purpose, {
    projectId: o.projectId,
    shotId: o.shotId,
    extra: o.request ? { request: o.request } : undefined,
  });
  const msg = await callModel(
    {
      db: deps.db,
      llm: deps.llm,
      settings: getLlmSettings(deps.db),
      purpose: o.purpose,
      promptVersion: sys.version,
      projectId: o.projectId,
      shotId: o.shotId,
      ...deps.turn,
    },
    {
      max_tokens: 32000,
      system: sys.text,
      messages: [{ role: 'user', content: o.ask }],
      output_config: { format: { type: 'json_schema', schema: schemaOf(o.schema) } },
    },
  );
  if (msg.stop_reason === 'refusal') throw new ToolError('The model declined this request.');
  if (msg.stop_reason === 'max_tokens') throw new ToolError('The answer was cut off.');
  const r = o.schema.safeParse(JSON.parse(textOf(msg) || 'null'));
  if (!r.success) throw new ToolError('The answer came back in the wrong shape.');
  return r.data;
}

/** Reads the project's story and lists its parts and what it needs. */
export const analyzeStory = (deps: Deps, projectId: string) =>
  guard(async () => {
    getProject(deps.db, projectId);
    return structured(deps, {
      purpose: 'story_analysis',
      projectId,
      ask: 'Analyze the story now.',
      schema: StoryAnalysis,
    });
  });

/** A new description for one shot, as the filmmaker asked. Not saved. */
export const assistShot = (deps: Deps, shotId: string, request: string) =>
  guard(async () => {
    const s = getShot(deps.db, shotId);
    return structured(deps, {
      purpose: 'shot_assist',
      projectId: s.project_id,
      shotId,
      request,
      ask: 'Make the change now.',
      schema: z.object({ description: z.string() }),
    });
  });

/**
 * Writes a shot's H3 prompt. Not saved; the screen saves what the filmmaker keeps. Only the voices
 * of the people who are heard go on the shot right away, so the prompt can use them.
 */
export const writeShotPrompt = (deps: Deps, shotId: string, notes: string) =>
  guard(async () => {
    const { shot: s } = addVoices(deps.db, getShot(deps.db, shotId));
    const written = await writePromptSections(
      {
        db: deps.db,
        projectId: s.project_id,
        call: {
          db: deps.db,
          llm: deps.llm,
          settings: getLlmSettings(deps.db),
          projectId: s.project_id,
        },
      },
      s,
      notes,
    );
    return {
      prompt_sections: written.sections,
      revision: s.revision,
      chars: joinPromptSections(written.sections).length,
      rewritten: written.rewritten,
      problems: written.check.problems,
      warnings: written.check.warnings,
    };
  });
