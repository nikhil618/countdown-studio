import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  refLabel,
  type PromptInfo,
  type PromptPreview,
  type PromptPurpose,
  type ShotJoin,
  PromptPurpose as PurposeSchema,
  joinPromptSections,
  retentionFor,
  studioSections,
} from '@studio/shared';
import type { ProjectAsset } from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assets,
  assetVersions,
  llmCalls,
  projectAssets,
  projects,
  promptActive,
  promptVersions,
  type AssetPicture,
} from '../db/schema.js';
import { badRequest, notFound, now } from '../lib/http.js';
import { getProject } from './projects.js';
import { getShot } from './shots.js';
import { projectPlaces } from './places.js';
import { PATTERN_RULES, STYLE_WORDS } from './clipstyle.js';
import { guideShot } from './promptguide.js';
import { describeStoryboard } from './storyboards.js';
import { getLlmSettings } from '../llm/settings.js';

type VarDef = { about: string };

export const VARIABLES: Record<string, VarDef> = {
  'project.name': { about: 'The film’s name' },
  'project.direction': { about: 'Your look and tone notes' },
  'project.frame_shape': { about: 'The frame shape, like 16:9' },
  'story.text': { about: 'The story or screenplay you gave it' },
  'library.assets': {
    about:
      'Characters, places, props and voices in this project, with their exact words and a short description',
  },
  'library.names': { about: 'Just the names and kinds of everything in this project' },
  'shots.list': { about: 'Every shot in the project, by code, with its length and title' },
  'shot.id': { about: 'The shot’s code, like S2-C3' },
  'shot.title': { about: 'The shot’s title' },
  'shot.seconds': { about: 'How long the shot is' },
  'shot.description': { about: 'What happens in the shot' },
  'shot.staging': { about: 'Where its action and camera are, if the Director set that' },
  'shot.prompt': { about: 'Its H3 prompt, if it has one' },
  'shot.storyboard': { about: 'Its storyboard, panel by panel, and whether it is merged' },
  'shot.before': { about: 'The shot before it: code, title and what happens' },
  'shot.after': { about: 'The shot after it: code, title and what happens' },
  'shot.pictures': {
    about: 'Its Picture refs, in load order, each with its <Subject N> tag, kind and exact words',
  },
  'shot.voices': { about: 'Its voices, each with its <Audio N> tag' },
  'shot.references': {
    about: 'The subject_definitions lines the studio puts at the top of the prompt',
  },
  'shot.retention': {
    about: 'The retention_analysis lines to start from: each reference keeps its look',
  },
  'project.pattern': {
    about: 'How this film breaks its story into clips, and the styles a clip can have',
  },
  'shot.style': { about: 'One take, or a clip with timed cuts inside' },
  'asset.name': { about: 'The asset being built' },
  'asset.description': { about: 'What you told the Director about it' },
  request: { about: 'What you just asked for' },
  'chat.history': { about: 'The older chat, to be shortened' },
};

const ASSET_VARS = [
  'project.name',
  'project.direction',
  'library.assets',
  'asset.name',
  'asset.description',
];

export const PURPOSES: Record<PromptPurpose, { name: string; when: string; vars: string[] }> = {
  director: {
    name: 'Director, whole film',
    when: 'The Whole film chat on Direct. It plans shots, picks refs and stages renders.',
    vars: [
      'project.name',
      'project.direction',
      'project.frame_shape',
      'project.pattern',
      'story.text',
      'library.assets',
      'shots.list',
      'shot.id',
      'shot.title',
      'shot.description',
    ],
  },
  director_shot: {
    name: 'Director, one shot',
    when: 'A shot’s own chat on Direct. It knows that shot and the ones on either side.',
    vars: [
      'project.name',
      'project.direction',
      'project.frame_shape',
      'library.names',
      'shot.id',
      'shot.title',
      'shot.seconds',
      'shot.style',
      'shot.description',
      'shot.pictures',
      'shot.voices',
      'shot.prompt',
      'shot.storyboard',
      'shot.before',
      'shot.after',
    ],
  },
  storyboard: {
    name: 'Storyboard builder',
    when: 'A storyboard’s chat in the Library. Plans the panels with you and draws them one at a time.',
    vars: [
      'project.name',
      'project.direction',
      'project.frame_shape',
      'shot.id',
      'shot.seconds',
      'shot.description',
      'shot.pictures',
      'shot.storyboard',
    ],
  },
  shot_prompt: {
    name: 'Shot prompt writer',
    when: 'Writes the structured H3 prompt for a shot.',
    vars: [
      'project.name',
      'project.direction',
      'project.frame_shape',
      'shot.id',
      'shot.seconds',
      'shot.description',
      'shot.pictures',
      'shot.voices',
      'shot.references',
      'shot.retention',
    ],
  },
  asset_character: {
    name: 'Asset builder, character',
    when: 'Build an asset, when the asset is a person or creature.',
    vars: ASSET_VARS,
  },
  asset_scene: {
    name: 'Asset builder, scene',
    when: 'Build an asset, when the asset is a place.',
    vars: ASSET_VARS,
  },
  asset_prop: {
    name: 'Asset builder, prop',
    when: 'Build an asset, when the asset is an object.',
    vars: ASSET_VARS,
  },
  story_analysis: {
    name: 'Story analysis',
    when: 'New project. Reads your story and lists the parts and the cast it needs.',
    vars: ['project.name', 'project.direction', 'story.text', 'library.assets'],
  },
  shot_assist: {
    name: 'Shot assist',
    when: 'Quick fixes to one shot from Takes and prompt.',
    vars: [
      'project.name',
      'shot.id',
      'shot.seconds',
      'shot.description',
      'shot.pictures',
      'shot.voices',
      'request',
    ],
  },
  scene_cards: {
    name: 'Card writer',
    when: 'Draft cards on Direct. Writes the scene card and the shot cards of one scene.',
    vars: [
      'project.name',
      'project.direction',
      'project.frame_shape',
      'story.text',
      'library.assets',
      'shots.list',
    ],
  },
  import_sort: {
    name: 'Import sorter',
    when: 'Import a project. Says what the pictures and sounds are that names and folders don’t.',
    vars: [],
  },
  blockout: {
    name: 'Blockout writer',
    when: 'Blockout on Direct. Turns what you describe into a 3D scene with camera moves.',
    vars: [
      'project.name',
      'project.direction',
      'project.frame_shape',
      'shot.id',
      'shot.title',
      'shot.seconds',
      'shot.description',
      'shot.staging',
      'shot.pictures',
      'request',
    ],
  },
  compaction: {
    name: 'Chat compaction',
    when: 'Shortens a long Director chat so it fits the model.',
    vars: ['project.name', 'chat.history'],
  },
};

const TAGS = /\{\{\s*([\w.]+)\s*\}\}/g;

let builtinDir = '';
export function setBuiltinPromptsDir(dir: string) {
  builtinDir = dir;
}

/** The built-in text for a purpose, read from prompts/builtin/<purpose>.md. */
export function builtinPrompt(purpose: PromptPurpose): string {
  const file = path.join(builtinDir, `${purpose}.md`);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
}

function activeFor(db: Db, purpose: PromptPurpose, scope: string): number | undefined {
  return db
    .select()
    .from(promptActive)
    .where(and(eq(promptActive.purpose, purpose), eq(promptActive.scope, scope)))
    .get()?.version;
}

const builtinHash = (purpose: PromptPurpose) =>
  createHash('sha256').update(builtinPrompt(purpose)).digest('hex');

type VersionRow = typeof promptVersions.$inferSelect;

/** Whether the built-in moved on since a custom version was saved or last kept. */
function builtinChange(
  purpose: PromptPurpose,
  row: VersionRow | undefined,
): PromptInfo['builtin_change'] {
  if (!row || row.text.trim() === builtinPrompt(purpose)) return 'none';
  if (!row.builtinHash) return 'unknown';
  return row.builtinHash === builtinHash(purpose) ? 'none' : 'changed';
}

const versionRow = (db: Db, purpose: PromptPurpose, version: number) =>
  db
    .select()
    .from(promptVersions)
    .where(and(eq(promptVersions.purpose, purpose), eq(promptVersions.version, version)))
    .get();

/** The text a call uses now: the project's override, else the global choice, else the built-in. */
export function resolvePrompt(db: Db, purpose: PromptPurpose, projectId?: string) {
  const version =
    (projectId ? activeFor(db, purpose, projectId) : undefined) ??
    activeFor(db, purpose, 'global') ??
    0;
  if (version === 0) return { version, text: builtinPrompt(purpose) };
  const row = versionRow(db, purpose, version);
  return row ? { version, text: row.text } : { version: 0, text: builtinPrompt(purpose) };
}

export function listPrompts(db: Db, projectId?: string): PromptInfo[] {
  if (projectId && !db.select().from(projects).where(eq(projects.id, projectId)).get()) {
    throw notFound('Project');
  }
  const versions = db.select().from(promptVersions).orderBy(desc(promptVersions.version)).all();
  const calls = db
    .select({
      purpose: llmCalls.purpose,
      version: llmCalls.promptVersion,
      n: sql<number>`count(*)`,
    })
    .from(llmCalls)
    .groupBy(llmCalls.purpose, llmCalls.promptVersion)
    .all();
  const count = (p: string, v: number) =>
    calls.find((c) => c.purpose === p && c.version === v)?.n ?? 0;
  return PurposeSchema.options.map((purpose) => {
    const r = resolvePrompt(db, purpose, projectId);
    const meta = PURPOSES[purpose];
    return {
      purpose,
      name: meta.name,
      when: meta.when,
      variables: meta.vars.map((name) => ({ name, about: VARIABLES[name]!.about })),
      builtin: builtinPrompt(purpose),
      builtin_calls: count(purpose, 0),
      active_version: r.version,
      active_text: r.text,
      builtin_change: builtinChange(
        purpose,
        versions.find((v) => v.purpose === purpose && v.version === r.version),
      ),
      project_override: !!projectId && activeFor(db, purpose, projectId) !== undefined,
      versions: versions
        .filter((v) => v.purpose === purpose && (v.scope === 'global' || v.scope === projectId))
        .map((v) => ({
          version: v.version,
          scope: v.scope,
          text: v.text,
          created_at: v.createdAt,
          calls: count(purpose, v.version),
        })),
    };
  });
}

export const getPrompt = (db: Db, purpose: PromptPurpose, projectId?: string) =>
  listPrompts(db, projectId).find((p) => p.purpose === purpose)!;

export function unknownVariables(purpose: PromptPurpose, text: string): string[] {
  const allowed = PURPOSES[purpose].vars;
  return [
    ...new Set([...text.matchAll(TAGS)].map((m) => m[1]!).filter((v) => !allowed.includes(v))),
  ];
}

/** The known variables a template uses, each once. */
export const usedVariables = (text: string): string[] => [
  ...new Set([...text.matchAll(TAGS)].map((m) => m[1]!).filter((v) => v in VARIABLES)),
];

export function savePrompt(
  db: Db,
  purpose: PromptPurpose,
  text: string,
  projectId?: string,
): PromptInfo {
  const unknown = unknownVariables(purpose, text);
  if (unknown.length) {
    throw badRequest({
      code: 'UNKNOWN_VARIABLE',
      message: `{{${unknown[0]}}} is not a variable this job knows.`,
      unknown,
    });
  }
  const scope = projectId ?? 'global';
  // Editing a version that is behind the built-in doesn't bring it up to date.
  const from = versionRow(db, purpose, resolvePrompt(db, purpose, projectId).version);
  const seen = builtinChange(purpose, from) === 'none' ? builtinHash(purpose) : from!.builtinHash;
  db.transaction((tx) => {
    const last = tx
      .select({ v: promptVersions.version })
      .from(promptVersions)
      .where(eq(promptVersions.purpose, purpose))
      .orderBy(desc(promptVersions.version))
      .get();
    const version = (last?.v ?? 0) + 1;
    tx.insert(promptVersions)
      .values({ purpose, version, scope, text, createdAt: now(), builtinHash: seen })
      .run();
    tx.insert(promptActive)
      .values({ purpose, scope, version })
      .onConflictDoUpdate({ target: [promptActive.purpose, promptActive.scope], set: { version } })
      .run();
  });
  return getPrompt(db, purpose, projectId);
}

/** Keeps the custom version in use as it is, until the built-in changes again. */
export function keepPrompt(db: Db, purpose: PromptPurpose, projectId?: string): PromptInfo {
  const { version } = resolvePrompt(db, purpose, projectId);
  db.update(promptVersions)
    .set({ builtinHash: builtinHash(purpose) })
    .where(and(eq(promptVersions.purpose, purpose), eq(promptVersions.version, version)))
    .run();
  return getPrompt(db, purpose, projectId);
}

/** Use a saved version (or 0, the built-in). For a project, `null` removes its override. */
export function activatePrompt(
  db: Db,
  purpose: PromptPurpose,
  version: number | null,
  projectId?: string,
): PromptInfo {
  const scope = projectId ?? 'global';
  if (version === null) {
    db.delete(promptActive)
      .where(and(eq(promptActive.purpose, purpose), eq(promptActive.scope, scope)))
      .run();
    return getPrompt(db, purpose, projectId);
  }
  if (version > 0) {
    const row = versionRow(db, purpose, version);
    if (!row || (row.scope !== 'global' && row.scope !== projectId))
      throw notFound('Prompt version');
  }
  db.insert(promptActive)
    .values({ purpose, scope, version })
    .onConflictDoUpdate({ target: [promptActive.purpose, promptActive.scope], set: { version } })
    .run();
  return getPrompt(db, purpose, projectId);
}

// ---------- Filling templates ----------

export type VarContext = {
  projectId?: string;
  shotId?: string;
  extra?: Record<string, string>;
};

/** Text on one line, shortened. */
const cut = (text: string, max: number) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** A character's voice, by the name to pick it with. */
const voiceIn = (all: ProjectAsset[], a: ProjectAsset) => {
  const v = a.voice_id && all.find((x) => x.asset_id === a.voice_id);
  return v ? `, whose voice is ${v.name}` : '';
};

/** An asset's other names, so the story and the shots can use any of them. */
const alsoCalled = (names: string[]) => (names.length ? `, also called ${names.join(', ')}` : '');

/** Its added pictures, by the names set_refs takes. */
const picturesIn = (a: ProjectAsset, added: AssetPicture[] = []) =>
  added.length
    ? ` [other pictures: ${added.map((v) => `${refLabel({ name: a.name, picture: v.name })}${v.words ? `: ${v.words}` : ''}`).join('; ')}]`
    : '';

/** Builds every variable a template can use from the project and shot. */
export function buildVars(db: Db, ctx: VarContext): Record<string, string> {
  const v: Record<string, string> = {};
  if (ctx.projectId) {
    const d = getProject(db, ctx.projectId);
    const info = new Map(
      d.assets.length
        ? db
            .select({
              id: assets.id,
              words: assetVersions.exactWords,
              notes: assets.notes,
              views: assetVersions.views,
            })
            .from(projectAssets)
            .innerJoin(assets, eq(assets.id, projectAssets.assetId))
            .innerJoin(
              assetVersions,
              and(
                eq(assetVersions.assetId, projectAssets.assetId),
                eq(assetVersions.version, projectAssets.version),
              ),
            )
            .where(eq(projectAssets.projectId, ctx.projectId))
            .all()
            .map((a) => [a.id, a])
        : [],
    );
    const added = (id: string) => info.get(id)?.views.filter((v) => v.added || v.words);
    const seen = new Map(
      projectPlaces(db, ctx.projectId).map((p) => [`${p.asset_id}:${p.version}`, p.shows]),
    );
    v['project.name'] = d.project.name;
    v['project.direction'] = d.project.direction || '(none given)';
    v['project.frame_shape'] = d.project.frame_shape;
    v['project.pattern'] = PATTERN_RULES[d.project.pattern];
    v['story.text'] = d.project.story || '(no story yet)';
    v['library.assets'] =
      d.assets
        .map((a) => {
          const i = info.get(a.asset_id);
          const about = cut(i?.notes ?? '', 240);
          const shows = seen.get(`${a.asset_id}:${a.version}`);
          return `- ${a.name} (${a.kind}${alsoCalled(a.also)}${voiceIn(d.assets, a)})${i?.words ? `: ${i.words}` : ''}${about ? ` [${about}]` : ''}${shows ? ` [the picture shows: ${shows}]` : ''}${picturesIn(a, added(a.asset_id))}`;
        })
        .join('\n') || '(nothing brought in yet)';
    v['library.names'] =
      d.assets
        .map(
          (a) =>
            `- ${a.name} (${a.kind}${alsoCalled(a.also)}${voiceIn(d.assets, a)})${picturesIn(a, added(a.asset_id))}`,
        )
        .join('\n') || '(nothing brought in yet)';
    const at = d.shots.findIndex((s) => s.id === ctx.shotId);
    const beside = (s: (typeof d.shots)[number] | undefined, none: string) =>
      s ? `${s.code} ${s.title}. ${cut(s.description, 400)}`.trim() : none;
    if (at >= 0) {
      const oneTake = (join: ShotJoin | null | undefined) =>
        join ? ` (One unbroken take with this shot. ${join.note})` : '';
      const next = d.shots[at + 1];
      v['shot.before'] =
        beside(d.shots[at - 1], '(none, this is the first)') + oneTake(d.shots[at]!.join);
      v['shot.after'] = beside(next, '(none, this is the last)') + oneTake(next?.join);
    }
    v['shots.list'] =
      d.shots
        .map(
          (s) =>
            `- ${s.code} ${s.title} (${s.duration_s}s, ${s.style}, ${s.status})${s.part ? ` [${s.part}]` : ''}${s.join ? ' [one take with the shot before]' : ''}`,
        )
        .join('\n') || '(no shots yet)';
  }
  if (ctx.shotId) {
    const s = getShot(db, ctx.shotId);
    const g = guideShot(db, s);
    v['shot.id'] = s.code;
    v['shot.title'] = s.title;
    v['shot.staging'] = s.staging
      ? `Action: ${s.staging.action_in}. Camera: ${s.staging.camera_in}. In view: ${s.staging.camera_sees}.`
      : '(not set)';
    v['shot.seconds'] = String(s.duration_s);
    v['shot.style'] = STYLE_WORDS[s.style];
    v['shot.description'] =
      (s.description || '(no description yet)') +
      (s.staging
        ? `\nThe action happens in: ${s.staging.action_in}. The camera is in: ${s.staging.camera_in}. The camera sees: ${s.staging.camera_sees}`
        : '');
    v['shot.pictures'] =
      g.pictures
        .map(
          (p, i) =>
            `<Subject ${i + 1}> ${p.name} (${p.kind})${p.exact_words ? `, exact words: ${p.exact_words}` : ', no exact words yet'}`,
        )
        .join('\n') || '(none)';
    v['shot.prompt'] = joinPromptSections(s.prompt_sections) || '(not written)';
    const board = describeStoryboard(db, s.id);
    v['shot.storyboard'] =
      board === '(none)' && !getLlmSettings(db).experimental
        ? '(none, and storyboards are switched off: never offer one)'
        : board;
    v['shot.voices'] =
      g.voices
        .map((r, i) => `<Audio ${i + 1}> ${r.of ? `the voice of ${r.of}` : r.name}`)
        .join('\n') || '(none)';
    v['shot.references'] = studioSections(g).subjects || '(no references)';
    v['shot.retention'] = retentionFor(g) || '(no references)';
  }
  return { ...v, ...ctx.extra };
}

/** Fills a template. Variables with no value for this context become empty. */
export function fill(text: string, vars: Record<string, string>): PromptPreview & { text: string } {
  const pieces: PromptPreview['pieces'] = [];
  const unknown = new Set<string>();
  let last = 0;
  for (const m of text.matchAll(TAGS)) {
    const at = m.index!;
    if (at > last) pieces.push({ text: text.slice(last, at), variable: null });
    const name = m[1]!;
    if (!(name in VARIABLES)) {
      unknown.add(name);
      pieces.push({ text: m[0], variable: null });
    } else pieces.push({ text: vars[name] ?? '', variable: name });
    last = at + m[0].length;
  }
  if (last < text.length) pieces.push({ text: text.slice(last), variable: null });
  return { pieces, unknown: [...unknown], text: pieces.map((p) => p.text).join('') };
}

/** The system prompt for a call, filled, with the version it came from. */
export function systemPrompt(db: Db, purpose: PromptPurpose, ctx: VarContext) {
  const r = resolvePrompt(db, purpose, ctx.projectId);
  return { version: r.version, text: fill(r.text, buildVars(db, ctx)).text };
}
