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

// ---------- Director chat ----------

export const ProposalKind = z.enum(['revise_shot', 'set_refs', 'set_prompt']);
export type ProposalKind = z.infer<typeof ProposalKind>;
export const ProposalStatus = z.enum(['pending', 'accepted', 'declined', 'stale']);

/** A change the Director suggests to a shot the filmmaker already has. */
export const Proposal = z.object({
  id: z.string(),
  shot_id: z.string(),
  shot_code: z.string(),
  turn_id: z.string(),
  kind: ProposalKind,
  reason: z.string(),
  /** The fields as they were when proposed, and the Director's version. */
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  status: ProposalStatus,
  created_at: z.string(),
  decided_at: z.string().nullable(),
});
export type Proposal = z.infer<typeof Proposal>;

export const ChatStep = z.object({
  tool: z.string(),
  label: z.string(),
  ok: z.boolean(),
});
export type ChatStep = z.infer<typeof ChatStep>;

/** One turn of the chat as shown: what the filmmaker said and what the Director did. */
export const ChatTurn = z.object({
  turn_id: z.string(),
  user: z.string(),
  shot_id: z.string().nullable(),
  reply: z.string(),
  steps: z.array(ChatStep),
  proposals: z.array(Proposal),
  /** Set when the turn ended badly: refused, cut off, cancelled or failed. */
  note: z.string().nullable(),
  created_at: z.string(),
  /** Older turns the model now sees only as a summary. */
  compacted: z.boolean(),
});
export type ChatTurn = z.infer<typeof ChatTurn>;

export const ChatHistory = z.object({
  turns: z.array(ChatTurn),
  running: z.boolean(),
  tokens: z.object({ input: z.number(), output: z.number() }),
});
export type ChatHistory = z.infer<typeof ChatHistory>;

export const ChatBody = z.object({
  text: z.string().trim().min(1).max(50_000),
  /** The shot on screen, if any. */
  shot_id: z.string().optional(),
});

/** Server-sent events from POST /projects/:id/chat/stream. */
export type ChatEvent =
  | { type: 'turn'; turn_id: string }
  | { type: 'text'; text: string }
  | { type: 'step'; step: ChatStep }
  | { type: 'proposal'; proposal: Proposal }
  | { type: 'shots_changed' }
  | { type: 'done'; note: string | null }
  | { type: 'error'; message: string };

// ---------- One-off model jobs ----------

export const StoryAnalysis = z.object({
  parts: z.array(z.object({ title: z.string(), summary: z.string() })),
  needs: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(['character', 'scene', 'prop', 'voice']),
      /** The library asset it matches, by exact name, or null when it must be built. */
      library_name: z.string().nullable(),
      description: z.string(),
    }),
  ),
});
export type StoryAnalysis = z.infer<typeof StoryAnalysis>;

export const ShotAssistBody = z.object({ request: z.string().trim().min(1).max(4000) });
export const ShotAssistResult = z.object({ description: z.string() });

export const WritePromptBody = z.object({ notes: z.string().max(4000).default('') });
export const WritePromptResult = z.object({
  prompt_sections: z.record(z.string(), z.string()),
  chars: z.number().int(),
});
