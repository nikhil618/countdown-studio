import { z } from 'zod';
import { patchOf } from './patch.js';

// ---------- Cloud model ----------

export const LLM_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
] as const;

/** OpenRouter's names for the same models. Any other OpenRouter model name can be typed in. */
export const OPENROUTER_MODELS = [
  { id: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5' },
  { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5' },
  { id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5' },
] as const;

export const LlmProvider = z.enum(['anthropic', 'openrouter']);
export type LlmProvider = z.infer<typeof LlmProvider>;

export const PROVIDER_LABEL: Record<LlmProvider, string> = {
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
};

/** What a provider starts with when it is picked. */
export const PROVIDER_DEFAULTS: Record<LlmProvider, { model: string; key_env: string }> = {
  anthropic: { model: 'claude-opus-5-5', key_env: 'ANTHROPIC_API_KEY' },
  openrouter: { model: 'anthropic/claude-opus-5.5', key_env: 'OPENROUTER_API_KEY' },
};

export const modelsFor = (p: LlmProvider): readonly { id: string; label: string }[] =>
  p === 'openrouter' ? OPENROUTER_MODELS : LLM_MODELS;

/** A model's friendly name, or the name itself when it is not in the list. */
export const modelLabel = (p: LlmProvider, id: string) =>
  modelsFor(p).find((m) => m.id === id)?.label ?? id;

export const LlmEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type LlmEffort = z.infer<typeof LlmEffort>;

export const LlmSettings = z.object({
  provider: LlmProvider.default('anthropic'),
  /** Model for the Director and the asset builder. */
  model: z.string().min(1).default('claude-opus-5-5'),
  /** Model for small jobs (shot assist, compaction); 'same' uses `model`. */
  small_model: z.string().min(1).default('same'),
  /**
   * Name of the .env variable with the API key. Empty uses the SDK's own sign-in (ant auth login),
   * which only Anthropic has.
   */
  key_env: z
    .union([z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), z.literal('')])
    .default('ANTHROPIC_API_KEY'),
  effort: LlmEffort.default('high'),
  /** Tool steps the Director may take in one turn. */
  max_steps: z.number().int().min(1).max(40).default(12),
  /** Keep the exact system and user prompts of each model call, to show beside the replies. */
  debug: z.boolean().default(false),
  /** Offer the features still being tried out: storyboards and blockouts. */
  experimental: z.boolean().default(false),
});
export type LlmSettings = z.infer<typeof LlmSettings>;

export const LlmSettingsView = LlmSettings.extend({ key_set: z.boolean() });
export type LlmSettingsView = z.infer<typeof LlmSettingsView>;

export const PatchLlmSettings = patchOf(LlmSettings);

/** One model call as it was sent, recorded while debug mode is on. */
export const LlmDebugCall = z.object({
  id: z.number().int(),
  at: z.string(),
  purpose: z.string(),
  /** 0 is the built-in prompt. */
  prompt_version: z.number().int(),
  model: z.string(),
  turn_id: z.string().nullable(),
  build_id: z.string().nullable(),
  system: z.string(),
  /** The conversation sent with it: user, assistant and tool messages, as plain text. */
  messages: z.array(z.object({ role: z.string(), text: z.string() })),
  tools: z.array(z.string()),
  output: z.string(),
  input_tokens: z.number().int(),
  output_tokens: z.number().int(),
  error: z.string().nullable(),
});
export type LlmDebugCall = z.infer<typeof LlmDebugCall>;

export const LlmTestResult = z.object({ ok: z.boolean(), message: z.string(), model: z.string() });

// ---------- Prompts ----------

export const PromptPurpose = z.enum([
  'director',
  'director_shot',
  'storyboard',
  'shot_prompt',
  'asset_character',
  'asset_scene',
  'asset_prop',
  'story_analysis',
  'shot_assist',
  'scene_cards',
  'import_sort',
  'blockout',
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
  /**
   * Whether the built-in has changed since the custom version in use was saved or last kept.
   * 'unknown': it was saved before the studio kept track.
   */
  builtin_change: z.enum(['none', 'changed', 'unknown']),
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

// H3 prompt sections and the guide checks live in promptguide.ts.

// ---------- Director chat ----------

/** Files the model can read with a message: pictures, PDFs and text. */
export const ATTACH_MIME = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
] as const;
export const MAX_ATTACHMENTS = 8;

/** A file sent with a chat message, stored once and referenced by its hash. */
export const Attachment = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  name: z.string().min(1).max(200),
  mime: z.enum(ATTACH_MIME),
});
export type Attachment = z.infer<typeof Attachment>;
export const AttachmentView = Attachment.extend({ url: z.string(), bytes: z.number().int() });
export type AttachmentView = z.infer<typeof AttachmentView>;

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

/** Accepting a suggested prompt can carry the filmmaker's own edits to it. */
export const AcceptProposalBody = z.object({
  prompt_sections: z.record(z.string(), z.string()).optional(),
});
export type AcceptProposalBody = z.infer<typeof AcceptProposalBody>;

/** Something a shot needs that the project doesn't have yet, so it must be built first. */
export const AssetNeed = z.object({
  name: z.string(),
  kind: z.enum(['character', 'scene', 'prop']),
  description: z.string(),
  /** The shots that need it, by code. */
  shots: z.array(z.string()).default([]),
});
export type AssetNeed = z.infer<typeof AssetNeed>;

export const ChatStep = z.object({
  tool: z.string(),
  label: z.string(),
  ok: z.boolean(),
  /** Set by request_assets: what to build before the shot can go on. */
  needs: z.array(AssetNeed).optional(),
  /** Set by check_shots: the shots it looked at, by id, so the chat can show where they stand. */
  checked: z.array(z.string()).optional(),
});
export type ChatStep = z.infer<typeof ChatStep>;

/** What a turn asked to have built. Two steps can ask for the same thing: the later one wins. */
export function neededAssets(steps: Pick<ChatStep, 'needs'>[]): AssetNeed[] {
  const byName = new Map<string, AssetNeed>();
  for (const n of steps.flatMap((s) => s.needs ?? [])) {
    const key = n.name.trim().toLowerCase();
    const shots = [...new Set([...(byName.get(key)?.shots ?? []), ...n.shots])];
    byName.set(key, { ...n, shots });
  }
  return [...byName.values()];
}

/** One turn of the chat as shown: what the filmmaker said and what the Director did. */
export const ChatTurn = z.object({
  turn_id: z.string(),
  user: z.string(),
  /** Files sent with the message. */
  attachments: z.array(AttachmentView.omit({ bytes: true })).default([]),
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
  /** The Director is answering in another of the project's chats: a shot's code, or "Whole film". */
  busy_in: z.string().nullable().default(null),
  /** The last turn before "Start fresh": the Director no longer sees it or anything older. */
  fresh_after: z.string().nullable().default(null),
  /** When it was last started fresh. */
  fresh_at: z.string().nullable().default(null),
  tokens: z.object({ input: z.number(), output: z.number() }),
});
export type ChatHistory = z.infer<typeof ChatHistory>;

export const ChatBody = z.object({
  text: z.string().trim().min(1).max(50_000),
  /** The shot on screen, if any. */
  shot_id: z.string().optional(),
  /** Which chat it goes to: the Whole film chat, or the chat of the shot on screen. */
  chat: z.enum(['film', 'shot']).default('film'),
  attachments: z.array(Attachment).max(MAX_ATTACHMENTS).default([]),
});

/** Names one of the project's Director chats: a shot's own, or with no shot, Whole film. */
export const ChatScope = z.object({ shot_id: z.string().min(1).optional() });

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

// ---------- Asset builder ----------

export const BuildKind = z.enum(['character', 'scene', 'prop']);
export type BuildKind = z.infer<typeof BuildKind>;

/** Views made once a look is accepted, so H3 keeps the asset the same in every shot. */
/**
 * Views made once a look is accepted, so H3 keeps the asset the same in every shot.
 * `ask` says, camera first, how this view differs from the accepted picture: an edit model
 * copies its reference picture unless told plainly where the camera goes. `angle` is the same
 * camera in the words the Qwen-Image-Edit 2511 Multiple-Angles LoRA was trained on, used
 * only when the views workflow loads that LoRA. `written`: this side of the place is not in the
 * accepted picture, so the chat model first writes what it shows; `ask` is used if it can't.
 */
export const BUILD_VIEWS: Record<
  BuildKind,
  { name: string; ask: string; angle?: string; written?: boolean }[]
> = {
  character: [
    { name: 'Front', ask: 'full body, seen from the front' },
    { name: 'Side', ask: 'full body, seen from the side' },
    { name: 'Back', ask: 'full body, seen from behind' },
    { name: 'Face', ask: 'a close-up of the face, looking at the camera' },
  ],
  prop: [
    {
      name: 'Front',
      ask: 'turn the camera to face the front of the object straight on',
      angle: 'front view eye-level shot medium shot',
    },
    {
      name: 'Back',
      ask: 'rotate the camera 180 degrees around the object to show its back, the side hidden in the reference picture',
      angle: 'back view eye-level shot medium shot',
    },
    {
      name: 'In a hand, for size',
      ask: 'show the object held in a plain human hand, to show its real size',
    },
    {
      name: 'Close detail',
      ask: 'move the camera in close on its most telling surface detail, filling the frame',
      angle: 'front-right quarter view elevated shot close-up',
    },
  ],
  scene: [
    {
      name: 'Reverse angle',
      ask: 'the camera now stands at the far end of the place and looks back toward the spot the reference picture was taken from, so what was on its left is on the right, what was far away is close, and the side of the place it did not show is the background',
      angle: 'back view eye-level shot wide shot',
      written: true,
    },
    {
      name: 'From the left',
      ask: 'the camera now stands at the left side of the place and looks straight across it to the right-hand side, so what was on the left is behind the camera and the right-hand side is the background',
      angle: 'left side view eye-level shot wide shot',
      written: true,
    },
    {
      name: 'From above',
      ask: 'raise the camera high and look down at the whole place from above, showing its layout and where things are',
      angle: 'front view high-angle shot wide shot',
    },
    {
      name: 'Close detail',
      ask: 'move the camera in close on one telling detail of the place, filling the frame, at eye level',
      angle: 'front-right quarter view eye-level shot close-up',
    },
  ],
};

export const BuildPicture = z.object({
  job_id: z.string(),
  /**
   * `held`: lined up, made once you approve a look. `waiting`: no pod has taken it yet (none is
   * ready, or none has the models it needs).
   */
  status: z.enum(['held', 'waiting', 'making', 'ready', 'failed']),
  url: z.string().nullable(),
  error: z.string().nullable(),
  /** Why it is waiting, while it waits. */
  waiting_for: z.string().nullable(),
});
export type BuildPicture = z.infer<typeof BuildPicture>;

/** Most reference pictures one build can have. */
export const MAX_BUILD_REFS = 3;

/** A picture every new option is made from, besides the words: a grown-up Kai for Kai as a child. */
export const BuildRef = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** The library asset's name, or the uploaded file's. */
  name: z.string().trim().min(1).max(200),
  /** The library asset it comes from; null for an uploaded picture. */
  asset_id: z.string().nullable().default(null),
  /** Which of the asset's pictures it is, such as Full sheet. */
  picture: z.string().max(200).default(''),
  /** What to use from it, in the filmmaker's words. */
  keep: z.string().trim().max(500).default(''),
});
export type BuildRef = z.infer<typeof BuildRef>;

export const AssetBuild = z.object({
  id: z.string(),
  project_id: z.string().nullable(),
  kind: BuildKind,
  name: z.string(),
  exact_words: z.string(),
  /** Characters: the look field by field (from the accepted look, else the latest round). */
  description: z.string(),
  edit_asset_id: z.string().nullable(),
  /** It makes one more picture of the edited asset, called this; null for any other build. */
  view_name: z.string().nullable().default(null),
  refs: z.array(BuildRef.extend({ url: z.string() })).default([]),
  /** How many references the chosen workflow takes; null when no workflow is chosen. */
  ref_room: z.number().int().nullable().default(null),
  /** The word the chosen workflow puts before every prompt to switch on its LoRA. */
  trigger_word: z.string().nullable().default(null),
  chat: z.array(
    z.object({
      you: z.boolean(),
      text: z.string(),
      round: z.number().int().optional(),
      attachments: z.array(AttachmentView.omit({ bytes: true })).optional(),
    }),
  ),
  rounds: z.array(
    z.object({
      note: z.string(),
      prompt: z.string(),
      description: z.string(),
      options: z.array(BuildPicture),
    }),
  ),
  look: BuildPicture.extend({ prompt: z.string() }).nullable(),
  views: z.array(
    BuildPicture.extend({
      name: z.string(),
      accepted: z.boolean(),
      /** A change asked for this view, used when it is made. */
      note: z.string(),
      /** An extra view you asked for, beyond the standard ones. */
      extra: z.boolean(),
    }),
  ),
  /** Make the usual views without being asked for each one. Off for new builds. */
  hold_views: z.boolean(),
  /**
   * The views differ from today's standard set: an extra view, a note, or a standard view the
   * build doesn't have yet (one added to the studio after the build started). Reset fixes it.
   */
  views_changed: z.boolean(),
  /** Views that need no camera words, that the build doesn't have. */
  more_views: z.array(z.string()).default([]),
  /** A new version starts from the asset's current picture (false: from scratch). */
  edit_from_current: z.boolean(),
  saved_asset_id: z.string().nullable(),
  running: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type AssetBuild = z.infer<typeof AssetBuild>;

export const CreateBuildBody = z.object({
  kind: BuildKind,
  name: z.string().trim().max(200).default(''),
  project_id: z.string().optional(),
  /** Make a new version of this library asset. */
  edit_asset_id: z.string().optional(),
  /** With edit_asset_id: start from its current picture (default) or from scratch. */
  edit_from_current: z.boolean().default(true),
  /** With edit_asset_id: add one picture with this name instead of making a new version. */
  view_name: z.string().trim().min(1).max(60).optional(),
  /** Make the usual views too, without being asked for each one. */
  hold_views: z.boolean().default(false),
});
export const BuildMessageBody = z.object({
  text: z.string().trim().min(1).max(20_000),
  attachments: z.array(Attachment).max(MAX_ATTACHMENTS).default([]),
});
export const PatchBuildBody = z.object({
  /** Only before anything is said or made. */
  kind: BuildKind.optional(),
  name: z.string().trim().max(200).optional(),
  view_name: z.string().trim().max(60).optional(),
  exact_words: z.string().max(10_000).optional(),
  hold_views: z.boolean().optional(),
  /** The whole list of reference pictures, in order. */
  refs: z.array(BuildRef).max(MAX_BUILD_REFS).optional(),
});
export const AddViewBody = z.object({
  name: z.string().trim().min(1).max(60),
  /** What the camera shows. Not needed for one of the build's `more_views`. */
  ask: z
    .string()
    .trim()
    .max(1000)
    .default('')
    .describe('What the camera shows, e.g. "a close-up of the face"'),
  note: z.string().max(2000).default(''),
});
export const AcceptLookBody = z.object({ job_id: z.string() });
export const RetryViewBody = z.object({ note: z.string().max(2000).default('') });
export const SaveBuildBody = z.object({
  add_to_project: z.boolean().default(true),
  /** The view to use as the cover; the accepted look otherwise. */
  cover: z.string().max(200).optional(),
});

// ---------- Conversations ----------

/** Where a conversation stands, from what it is waiting on. */
export const ConversationStatus = z.enum(['needs_you', 'making', 'waiting', 'saved', 'paused']);
export type ConversationStatus = z.infer<typeof ConversationStatus>;

/** One conversation in a project: an asset build, a shot's storyboard, or a Director chat. */
export const Conversation = z.object({
  /**
   * `build:<id>`, `storyboard:<shot id>`, `director:<project id>` for the Whole film chat, or
   * `director:<project id>:<shot id>` for one shot's chat.
   */
  key: z.string(),
  type: z.enum(['build', 'storyboard', 'director']),
  /** The build's kind, or the same as `type`. */
  kind: z.enum(['character', 'scene', 'prop', 'storyboard', 'director']),
  title: z.string(),
  project_id: z.string().nullable(),
  build_id: z.string().nullable(),
  /** Set on a shot's own Director chat, and on its storyboard's chat. */
  shot_id: z.string().nullable(),
  /** The newest turn in it, for Direct to scroll to. */
  turn_id: z.string().nullable(),
  last_text: z.string(),
  last_at: z.string(),
  messages: z.number().int(),
  status: ConversationStatus,
  /** What it needs from you, or why it waits, in plain words. */
  status_text: z.string(),
  /** Renders still out, and renders finished. */
  pending: z.number().int(),
  done: z.number().int(),
  /** Up to 4 pictures from it: the newest options, or the chosen look. */
  thumbs: z.array(z.string()),
  /** Builds waiting for a pick: the newest options, to pick from without opening the chat. */
  options: z.array(BuildPicture),
  /** Builds: how many views are made and waiting for your OK. */
  views_to_accept: z.number().int(),
  ready_to_save: z.boolean(),
  saved_asset_id: z.string().nullable(),
  starred: z.boolean(),
  tags: z.array(z.string()),
  archived: z.boolean(),
});
export type Conversation = z.infer<typeof Conversation>;

export const ConversationList = z.object({
  conversations: z.array(Conversation),
  tags: z.array(z.object({ tag: z.string(), count: z.number().int() })),
  /** Chats that need you: the Director and the Library count once each. Archived builds left out. */
  needs_you: z.number().int(),
});
export type ConversationList = z.infer<typeof ConversationList>;

export const PatchConversationBody = z.object({
  starred: z.boolean().optional(),
  tags: z.array(z.string().trim().toLowerCase().min(1).max(40)).max(20).optional(),
  archived: z.boolean().optional(),
});
export type PatchConversationBody = z.infer<typeof PatchConversationBody>;
