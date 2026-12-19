import Anthropic from '@anthropic-ai/sdk';
import { eq } from 'drizzle-orm';
import {
  LlmSettings,
  PROVIDER_DEFAULTS,
  type LlmSettingsView,
  type PromptPurpose,
} from '@studio/shared';
import { readSecret } from '../config.js';
import type { Db } from '../db/index.js';
import { llmCalls, settings } from '../db/schema.js';
import { now } from '../lib/http.js';

const KEY = 'llm';

export function getLlmSettings(db: Db): LlmSettings {
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  return LlmSettings.parse(row?.value ?? {});
}

export function llmSettingsView(db: Db): LlmSettingsView {
  const s = getLlmSettings(db);
  return { ...s, key_set: s.key_env ? Boolean(readSecret(s.key_env)) : true };
}

export function setLlmSettings(db: Db, patch: Partial<LlmSettings>): LlmSettingsView {
  const cur = getLlmSettings(db);
  // A new provider starts on its own model names and key, unless the patch names them too.
  const switched =
    patch.provider && patch.provider !== cur.provider
      ? { ...PROVIDER_DEFAULTS[patch.provider], small_model: 'same' }
      : {};
  const next = LlmSettings.parse({ ...cur, ...switched, ...patch });
  db.insert(settings)
    .values({ key: KEY, value: next })
    .onConflictDoUpdate({ target: settings.key, set: { value: next } })
    .run();
  return llmSettingsView(db);
}

/** Model for a job: small jobs may use the cheaper model. */
export function modelFor(s: LlmSettings, purpose: PromptPurpose): string {
  const small = purpose === 'shot_assist' || purpose === 'compaction';
  return small && s.small_model !== 'same' ? s.small_model : s.model;
}

export class LlmNotConfigured extends Error {
  override name = 'LlmNotConfigured';
}

/**
 * A Messages API client. For Anthropic: with a key name set, the key comes from that .env
 * variable; with none, the SDK finds credentials itself (ANTHROPIC_API_KEY, or an
 * `ant auth login` profile). For OpenRouter: the same client pointed at OpenRouter's
 * Messages endpoint, with the key from .env sent as a bearer token.
 */
export type ClientFactory = (s: LlmSettings) => Anthropic;

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api';

export function makeClient(
  s: LlmSettings,
  opts: { env?: NodeJS.ProcessEnv; openrouterBaseUrl?: string } = {},
): Anthropic {
  if (s.provider === 'openrouter') {
    if (!s.key_env)
      throw new LlmNotConfigured(
        'OpenRouter needs a key name. Set it in Settings, Cloud model (for example OPENROUTER_API_KEY).',
      );
    const key = readSecret(s.key_env, opts.env);
    if (!key)
      throw new LlmNotConfigured(
        `${s.key_env} is not set in .env. Add it, then restart the studio.`,
      );
    // apiKey null so an ANTHROPIC_API_KEY in the environment is never sent to OpenRouter.
    return new Anthropic({
      apiKey: null,
      authToken: key,
      baseURL: opts.openrouterBaseUrl ?? OPENROUTER_BASE_URL,
      ...CLIENT_LIMITS,
    });
  }
  if (s.key_env) {
    const key = readSecret(s.key_env, opts.env);
    if (!key)
      throw new LlmNotConfigured(
        `${s.key_env} is not set in .env. Add it, then restart the studio.`,
      );
    return new Anthropic({ apiKey: key, ...CLIENT_LIMITS });
  }
  return new Anthropic(CLIENT_LIMITS);
}

export const defaultClientFactory: ClientFactory = (s) => makeClient(s);

/** Each model request may take up to 10 minutes; failed connections and overloads retry twice. */
const CLIENT_LIMITS = { timeout: 10 * 60_000, maxRetries: 2 };

/** Records one model call's tokens, against the prompt version it used. */
export function recordUsage(
  db: Db,
  call: {
    purpose: PromptPurpose;
    promptVersion: number;
    model: string;
    projectId?: string | null;
    shotId?: string | null;
    usage: Anthropic.Usage;
  },
) {
  db.insert(llmCalls)
    .values({
      purpose: call.purpose,
      promptVersion: call.promptVersion,
      model: call.model,
      projectId: call.projectId ?? null,
      shotId: call.shotId ?? null,
      inputTokens: call.usage.input_tokens,
      outputTokens: call.usage.output_tokens,
      cacheReadTokens: call.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: call.usage.cache_creation_input_tokens ?? 0,
      createdAt: now(),
    })
    .run();
}
