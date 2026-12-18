import { z } from 'zod';

// ---------- Cloud model ----------

export const LLM_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
] as const;

export const LlmEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export const LlmSettings = z.object({
  provider: z.literal('anthropic').default('anthropic'),
  /** Model for the Director and the asset builder. */
  model: z.string().min(1).default('claude-opus-5-5'),
  /** Model for small jobs (shot assist, compaction); 'same' uses `model`. */
  small_model: z.string().min(1).default('same'),
  /** Name of the .env variable with the API key. Empty uses the SDK's own sign-in (ant auth login). */
  key_env: z
    .union([z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), z.literal('')])
    .default('ANTHROPIC_API_KEY'),
  effort: LlmEffort.default('high'),
  /** Tool steps the Director may take in one turn. */
  max_steps: z.number().int().min(1).max(40).default(12),
});
export type LlmSettings = z.infer<typeof LlmSettings>;

export const LlmSettingsView = LlmSettings.extend({ key_set: z.boolean() });
export type LlmSettingsView = z.infer<typeof LlmSettingsView>;

export const PatchLlmSettings = LlmSettings.partial();

export const LlmTestResult = z.object({ ok: z.boolean(), message: z.string(), model: z.string() });

// ---------- Prompts ----------

export const PromptPurpose = z.enum([
  'director',
  'shot_prompt',
  'asset_character',
  'asset_scene',
  'asset_prop',
  'story_analysis',
  'shot_assist',
  'compaction',
]);
export type PromptPurpose = z.infer<typeof PromptPurpose>;

export const PromptVariable = z.object({ name: z.string(), about: z.string() });

export const PromptVersion = z.object({
  version: z.number().int(),
  scope: z.string(),
  text: z.string(),
  created_at: z.string(),
  calls: z.number().int(),
});
export type PromptVersion = z.infer<typeof PromptVersion>;

export const PromptInfo = z.object({
  purpose: PromptPurpose,
  name: z.string(),
  when: z.string(),
  variables: z.array(PromptVariable),
  builtin: z.string(),
  builtin_calls: z.number().int(),
  /** 0 = the built-in. */
  active_version: z.number().int(),
  active_text: z.string(),
  /** Set when a project overrides the global choice. */
  project_override: z.boolean(),
  versions: z.array(PromptVersion),
});
export type PromptInfo = z.infer<typeof PromptInfo>;

export const SavePromptBody = z.object({
  text: z.string().min(1).max(100_000),
  /** Save for one project only. */
  project_id: z.string().optional(),
});
export const ActivatePromptBody = z.object({
  version: z.number().int().min(0),
  project_id: z.string().optional(),
});
export const PreviewPromptBody = z.object({
  text: z.string().max(100_000).optional(),
  project_id: z.string().optional(),
  shot_id: z.string().optional(),
});
export const PromptPreview = z.object({
  pieces: z.array(z.object({ text: z.string(), variable: z.string().nullable() })),
  unknown: z.array(z.string()),
});
export type PromptPreview = z.infer<typeof PromptPreview>;

// ---------- H3 prompt sections ----------

/** The sections of a structured H3 prompt, in order. */
export const H3_SECTIONS = [
  { key: 'output', header: 'OUTPUT SPECIFICATION' },
  { key: 'look', header: 'OVERALL LOOK' },
  { key: 'characters', header: 'CHARACTER AND SPATIAL CONTINUITY' },
  { key: 'props', header: 'PROP STATE CONTINUITY' },
  { key: 'timeline', header: 'TIMELINE AND REFERENCE MAPPING' },
  { key: 'negative', header: 'NEGATIVE CONSTRAINTS' },
] as const;

/** Joins prompt sections into the text sent to the workflow. Unknown keys follow, in order. */
export function joinPromptSections(sections: Record<string, string> | null): string {
  if (!sections) return '';
  const known: string[] = H3_SECTIONS.map((s) => s.key);
  const parts: string[] = [];
  for (const s of H3_SECTIONS) {
    const t = sections[s.key]?.trim();
    if (t) parts.push(`[${s.header}]\n${t}`);
  }
  for (const [k, v] of Object.entries(sections)) {
    if (!known.includes(k) && v.trim()) parts.push(v.trim());
  }
  return parts.join('\n\n');
}
