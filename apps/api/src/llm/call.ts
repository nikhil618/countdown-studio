import type Anthropic from '@anthropic-ai/sdk';
import type { LlmDebugCall, LlmSettings, PromptPurpose } from '@studio/shared';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { llmDebug } from '../db/schema.js';
import { now } from '../lib/http.js';
import { expandAttachments } from '../lib/attachments.js';
import { recordProblem } from '../store/system.js';
import { modelFor, recordUsage, type ClientFactory } from './settings.js';

const PURPOSE_LABEL: Partial<Record<PromptPurpose, string>> = {
  director: 'Director',
  director_shot: 'Director',
  shot_prompt: 'Shot prompt writer',
  asset_character: 'Character builder',
  asset_scene: 'Scene builder',
  asset_prop: 'Prop builder',
  storyboard: 'Storyboard builder',
  story_analysis: 'Story analysis',
  shot_assist: 'Shot assist',
  scene_cards: 'Card writer',
  import_sort: 'Import sorter',
  blockout: 'Blockout writer',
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
  /** Where the call came from, so debug mode can show it beside the right reply. */
  turnId?: string | null;
  buildId?: string | null;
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
  // Free models behind OpenRouter may limit how big a picture sent inline can be.
  const messages = await expandAttachments(params.messages, {
    smallPictures: ctx.settings.provider === 'openrouter',
  });
  const stream = client.beta.messages.stream(
    {
      ...params,
      messages,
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
    if (ctx.settings.debug) recordDebug(ctx, model, params, null, describeLlmError(e));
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
  if (ctx.settings.debug) recordDebug(ctx, model, params, msg, null);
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

const DEBUG_KEEP = 500;

type Blockish = {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
};

/** A message's content as plain text: tool calls and results shown inline, pictures named. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Blockish[])
    .map((b) => {
      if (b.type === 'text') return b.text ?? '';
      if (b.type === 'tool_use') return `[calls ${b.name}] ${JSON.stringify(b.input)}`;
      if (b.type === 'tool_result')
        return `[${b.is_error ? 'tool error' : 'tool result'}] ${contentText(b.content)}`;
      if (b.type === 'image') return '[picture]';
      if (b.type === 'attachment') return `[attached ${(b as { name?: string }).name}]`;
      if (b.type === 'thinking' || b.type === 'redacted_thinking') return '';
      return `[${b.type}]`;
    })
    .filter(Boolean)
    .join('\n');
}

/** Keeps exactly what was sent, for Settings' debug mode. Only the newest calls are kept. */
function recordDebug(
  ctx: CallContext,
  model: string,
  params: Omit<Params, 'model'>,
  msg: BetaMessage | null,
  error: string | null,
) {
  try {
    const system =
      typeof params.system === 'string'
        ? params.system
        : (params.system ?? []).map((b) => b.text).join('\n\n');
    ctx.db
      .insert(llmDebug)
      .values({
        at: now(),
        purpose: ctx.purpose,
        promptVersion: ctx.promptVersion,
        model: msg?.model ?? model,
        projectId: ctx.projectId ?? null,
        turnId: ctx.turnId ?? null,
        buildId: ctx.buildId ?? null,
        system,
        messages: params.messages.map((m) => ({ role: m.role, text: contentText(m.content) })),
        tools: (params.tools ?? []).map((t) => ('name' in t ? t.name : t.type)),
        output: msg ? contentText(msg.content) : '',
        inputTokens: msg
          ? msg.usage.input_tokens +
            (msg.usage.cache_read_input_tokens ?? 0) +
            (msg.usage.cache_creation_input_tokens ?? 0)
          : 0,
        outputTokens: msg?.usage.output_tokens ?? 0,
        error,
      })
      .run();
    ctx.db
      .delete(llmDebug)
      .where(
        lt(
          llmDebug.id,
          sql`(SELECT id FROM ${llmDebug} ORDER BY id DESC LIMIT 1 OFFSET ${DEBUG_KEEP - 1})`,
        ),
      )
      .run();
  } catch {
    // Debug notes never get in the way of the call itself.
  }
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

/** Debug calls for one Director turn, one asset build or one project, oldest first. */
export function listDebugCalls(
  db: Db,
  q: { turn_id?: string; build_id?: string; project_id?: string; limit: number },
): LlmDebugCall[] {
  const conds = [
    q.turn_id && eq(llmDebug.turnId, q.turn_id),
    q.build_id && eq(llmDebug.buildId, q.build_id),
    q.project_id && eq(llmDebug.projectId, q.project_id),
  ].filter((c) => !!c);
  return db
    .select()
    .from(llmDebug)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(llmDebug.id))
    .limit(q.limit)
    .all()
    .reverse()
    .map((r) => ({
      id: r.id,
      at: r.at,
      purpose: r.purpose,
      prompt_version: r.promptVersion,
      model: r.model,
      turn_id: r.turnId,
      build_id: r.buildId,
      system: r.system,
      messages: r.messages as { role: string; text: string }[],
      tools: r.tools,
      output: r.output,
      input_tokens: r.inputTokens,
      output_tokens: r.outputTokens,
      error: r.error,
    }));
}

export function clearDebugCalls(db: Db) {
  db.delete(llmDebug).run();
}
