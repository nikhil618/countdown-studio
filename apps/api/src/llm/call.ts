import type Anthropic from '@anthropic-ai/sdk';
import type { LlmSettings, PromptPurpose } from '@studio/shared';
import type { Db } from '../db/index.js';
import { recordProblem } from '../store/system.js';
import { modelFor, recordUsage, type ClientFactory } from './settings.js';

const PURPOSE_LABEL: Partial<Record<PromptPurpose, string>> = {
  director: 'Director',
  shot_prompt: 'Shot prompt writer',
  asset_character: 'Character builder',
  asset_scene: 'Scene builder',
  asset_prop: 'Prop builder',
  story_analysis: 'Story analysis',
  shot_assist: 'Shot assist',
  compaction: 'Chat summary',
};

type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
export type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

/** Anthropic models that take server-side refusal fallbacks (`fallbacks: 'default'`). */
const FALLBACK_MODELS = new Set([
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
]);

export type CallContext = {
  db: Db;
  llm: ClientFactory;
  settings: LlmSettings;
  purpose: PromptPurpose;
  promptVersion: number;
  projectId?: string | null;
  shotId?: string | null;
  signal?: AbortSignal;
  onText?: (text: string) => void;
};

/**
 * One streamed model call. Adds the job's model and effort, adaptive thinking, automatic
 * prompt caching and (where the model supports it) a server-side fallback when a request is
 * declined, then records the tokens against the prompt version.
 */
export async function callModel(
  ctx: CallContext,
  params: Omit<Params, 'model'> & { model?: string },
): Promise<BetaMessage> {
  const model = params.model ?? modelFor(ctx.settings, ctx.purpose);
  const client = ctx.llm(ctx.settings);
  // Server-side fallbacks are an Anthropic API feature; OpenRouter does not take them.
  const fallback = ctx.settings.provider === 'anthropic' && FALLBACK_MODELS.has(model);
  const stream = client.beta.messages.stream(
    {
      ...params,
      model,
      thinking: params.thinking ?? { type: 'adaptive' },
      output_config: { effort: ctx.settings.effort, ...params.output_config },
      cache_control: params.cache_control ?? { type: 'ephemeral' },
      ...(fallback && {
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default' as const,
      }),
    },
    { signal: ctx.signal },
  );
  if (ctx.onText) stream.on('text', ctx.onText);
  let msg: BetaMessage;
  try {
    msg = await stream.finalMessage();
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name !== 'APIUserAbortError' && name !== 'AbortError') {
      recordProblem(ctx.db, {
        kind: 'llm_failed',
        message: `${PURPOSE_LABEL[ctx.purpose] ?? ctx.purpose}: ${describeLlmError(e)}`,
        projectId: ctx.projectId,
        shotId: ctx.shotId,
      });
    }
    throw e;
  }
  recordUsage(ctx.db, {
    purpose: ctx.purpose,
    promptVersion: ctx.promptVersion,
    model: msg.model,
    projectId: ctx.projectId,
    shotId: ctx.shotId,
    usage: msg.usage as unknown as Anthropic.Usage,
  });
  return msg;
}

export const textOf = (msg: { content: { type: string; text?: string }[] }) =>
  msg.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');

/** A short message for a failed model call. */
export function describeLlmError(e: unknown): string {
  const err = e as { status?: number; name?: string; message?: string };
  if (err?.name === 'LlmNotConfigured') return err.message ?? 'The cloud model is not set up.';
  if (err?.status === 401) return 'The API key was refused. Check Settings, Cloud model.';
  if (err?.status === 404) return 'The model was not found. Check Settings, Cloud model.';
  if (err?.status === 429) return 'The model is rate limited right now. Try again in a minute.';
  if (err?.status === 529 || err?.status === 503) return 'The model is overloaded. Try again soon.';
  if (err?.name === 'APIConnectionTimeoutError') return 'The model took too long to answer.';
  if (err?.name === 'APIConnectionError') return 'Could not reach the cloud model provider.';
  if (err?.name === 'APIUserAbortError' || err?.name === 'AbortError') return 'Stopped.';
  return err?.message ?? String(e);
}
