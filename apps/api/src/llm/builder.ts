import type Anthropic from '@anthropic-ai/sdk';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUILD_VIEWS,
  type AssetBuild,
  type Attachment,
  type BuildKind,
  type BuildPicture,
  type PromptPurpose,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assetBuilds,
  assetVersions,
  blobs,
  jobs,
  projectAssets,
  projects,
  workflows,
} from '../db/schema.js';
import { modelFiles, type ComfyGraph } from '../comfy/graph.js';
import { HttpError, badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { queueImageJob } from '../store/jobs.js';
import { waitingReasons } from '../store/jobmeta.js';
import { addVersion, fileUrl, getAsset, importAsset, patchAsset } from '../store/library.js';
import { systemPrompt } from '../store/prompts.js';
import { globalDefaults, projectDefaults } from '../store/workflows.js';
import { callModel, describeLlmError, textOf } from './call.js';
import { attachmentBlock } from '../lib/attachments.js';
import { getLlmSettings, type ClientFactory } from './settings.js';

type Row = typeof assetBuilds.$inferSelect;
type Block = Anthropic.Beta.Messages.BetaContentBlockParam;
type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
export type BuilderDeps = { db: Db; llm: ClientFactory; kick: () => void };

const OPTIONS = 4;
const MAX_STEPS = 4;
const busy = new Set<string>();
/** Is the builder still answering in this build? */
export const buildBusy = (id: string) => busy.has(id);

const PURPOSE: Record<BuildKind, PromptPurpose> = {
  character: 'asset_character',
  scene: 'asset_scene',
  prop: 'asset_prop',
};

function row(db: Db, id: string): Row {
  const r = db.select().from(assetBuilds).where(eq(assetBuilds.id, id)).get();
  if (!r) throw notFound('Asset build');
  return r;
}

const update = (db: Db, id: string, patch: Partial<Row>) =>
  db
    .update(assetBuilds)
    .set({ ...patch, updatedAt: now() })
    .where(eq(assetBuilds.id, id))
    .run();

type JobRow = typeof jobs.$inferSelect;

function jobRows(db: Db, ids: string[]): Map<string, JobRow> {
  const rows = ids.length ? db.select().from(jobs).where(inArray(jobs.id, ids)).all() : [];
  return new Map(rows.map((j) => [j.id, j]));
}

/** The picture a job made: its named output when asked for, else its first picture. */
function pickOutput(j: JobRow, output?: string) {
  if (output) return j.outputs.find((o) => o.name === output);
  return j.outputs.find((o) => o.mime.startsWith('image/')) ?? j.outputs[0];
}

function picture(
  rows: Map<string, JobRow>,
  id: string,
  output?: string,
  reasons: Map<string, string> = new Map(),
): BuildPicture {
  const j = rows.get(id);
  if (!j)
    return {
      job_id: id,
      status: 'failed',
      url: null,
      error: 'The job is gone.',
      waiting_for: null,
    };
  const out = pickOutput(j, output);
  const status: BuildPicture['status'] =
    j.status === 'succeeded' && out
      ? 'ready'
      : j.status === 'failed' || j.status === 'canceled' || j.status === 'succeeded'
        ? 'failed'
        : j.status === 'staged' || j.status === 'queued'
          ? 'waiting'
          : 'making';
  return {
    job_id: j.id,
    status,
    url: status === 'ready' ? fileUrl(out!.sha256) : null,
    error: status === 'failed' ? (j.error ?? 'No picture came back.') : null,
    waiting_for:
      status === 'waiting' ? (reasons.get(j.id) ?? j.error ?? 'Waiting for a pod.') : null,
  };
}

export function buildDto(db: Db, r: Row): AssetBuild {
  const ids = [
    ...r.rounds.flatMap((x) => x.job_ids),
    ...(r.look ? [r.look.job_id] : []),
    ...r.views.map((v) => v.job_id),
  ];
  const rows = jobRows(db, ids);
  const reasons = waitingReasons(db, [...rows.values()]);
  const pic = (id: string, output?: string) => picture(rows, id, output, reasons);
  return {
    id: r.id,
    project_id: r.projectId,
    kind: r.kind as BuildKind,
    name: r.name,
    exact_words: r.exactWords,
    description: r.look?.description ?? r.rounds.at(-1)?.description ?? '',
    edit_asset_id: r.editAssetId,
    chat: r.log,
    rounds: r.rounds.map((x) => ({
      note: x.note,
      prompt: x.prompt,
      description: x.description ?? '',
      options: x.job_ids.map((id) => pic(id)),
    })),
    look: r.look ? { ...pic(r.look.job_id), prompt: r.look.prompt } : null,
    views: r.views.map((v) => ({
      ...pic(v.job_id, v.output),
      name: v.name,
      accepted: v.accepted,
    })),
    saved_asset_id: r.savedAssetId,
    running: busy.has(r.id),
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

export const getBuild = (db: Db, id: string) => buildDto(db, row(db, id));

export function listBuilds(db: Db, projectId?: string, assetId?: string) {
  return db
    .select()
    .from(assetBuilds)
    .where(
      and(
        projectId
          ? or(eq(assetBuilds.projectId, projectId), isNull(assetBuilds.projectId))
          : undefined,
        // The builds that made a library asset, or a version of it.
        assetId
          ? or(eq(assetBuilds.savedAssetId, assetId), eq(assetBuilds.editAssetId, assetId))
          : undefined,
      ),
    )
    .orderBy(desc(assetBuilds.updatedAt))
    .limit(100)
    .all()
    .map((r) => buildDto(db, r));
}

const greeting = (kind: BuildKind, name: string) =>
  `Describe the ${kind}${name ? ` ${name}` : ''} and I’ll make ${OPTIONS} options to choose from.`;

export function createBuild(
  db: Db,
  b: { kind: BuildKind; name: string; project_id?: string; edit_asset_id?: string },
) {
  if (b.project_id && !db.select().from(projects).where(eq(projects.id, b.project_id)).get())
    throw notFound('Project');
  let name = b.name;
  let words = '';
  let first = greeting(b.kind, name);
  if (b.edit_asset_id) {
    const a = getAsset(db, b.edit_asset_id);
    if (a.kind !== b.kind) throw badRequest('That asset is a different kind.');
    name ||= a.name;
    words = a.exact_words;
    first = `This is ${a.name} as it is now. What should change? I’ll make ${OPTIONS} new options and keep the rest the same.`;
  }
  const id = newId('build');
  const t = now();
  db.insert(assetBuilds)
    .values({
      id,
      projectId: b.project_id ?? null,
      kind: b.kind,
      name,
      exactWords: words,
      editAssetId: b.edit_asset_id ?? null,
      messages: [],
      log: [{ you: false, text: first }],
      rounds: [],
      look: null,
      views: [],
      createdAt: t,
      updatedAt: t,
    })
    .run();
  return getBuild(db, id);
}

export function patchBuild(
  db: Db,
  id: string,
  b: { kind?: BuildKind; name?: string; exact_words?: string },
) {
  const r = row(db, id);
  if (b.kind && b.kind !== r.kind) {
    // A build only changes kind while nothing has been said or made in it.
    if (r.rounds.length || r.editAssetId || r.log.some((m) => m.you))
      throw conflict({ code: 'BUILD_STARTED', message: 'Start a new build to make another kind.' });
    update(db, id, {
      kind: b.kind,
      log: [{ you: false, text: greeting(b.kind, b.name ?? r.name) }],
    });
  }
  update(db, id, {
    ...(b.name !== undefined && { name: b.name }),
    ...(b.exact_words !== undefined && { exactWords: b.exact_words }),
  });
  return getBuild(db, id);
}

function defaultsFor(db: Db, r: Row) {
  return r.projectId ? projectDefaults(db, r.projectId).effective : globalDefaults(db);
}

function workflowFor(db: Db, r: Row): string {
  const kind = r.kind as BuildKind;
  const id = defaultsFor(db, r)[kind];
  if (!id) {
    throw badRequest({
      code: 'NO_WORKFLOW',
      message: `Choose a default ${kind} workflow in Settings first.`,
    });
  }
  return id;
}

/**
 * The workflow that makes a character's reference sheets in one run, when one is chosen in
 * Settings. Without it, views are made one by one with the look workflow.
 */
function sheetWorkflowFor(db: Db, r: Row): string | null {
  return r.kind === 'character' ? (defaultsFor(db, r).character_views ?? null) : null;
}

/** Views a sheet workflow makes, by output name. */
const SHEET_VIEWS = [
  { name: 'Turnaround', output: 'turnaround' },
  { name: 'Bust', output: 'bust' },
];

/** The picture a job made, as an input for the next job. */
function outputRef(db: Db, jobId: string, name: string, output?: string) {
  const j = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
  const out = j && j.status === 'succeeded' ? pickOutput(j, output) : undefined;
  if (!out || !out.mime.startsWith('image/'))
    throw conflict({ code: 'NOT_READY', message: 'That picture is not ready yet.' });
  return {
    sha256: out.sha256,
    filename: `${name}.${out.filename.split('.').pop() ?? 'png'}`,
    mime: out.mime,
  };
}

/** The asset being edited, as the starting picture for new options. */
function editRef(db: Db, r: Row) {
  if (!r.editAssetId) return [];
  const a = getAsset(db, r.editAssetId);
  return [{ sha256: a.latest.sha256, filename: a.latest.filename, mime: a.latest.mime }];
}

function makeLooks(
  deps: BuilderDeps,
  id: string,
  prompt: string,
  note: string,
  description?: string,
) {
  const r = row(deps.db, id);
  const wf = workflowFor(deps.db, r);
  const refs = editRef(deps.db, r);
  const ids = Array.from({ length: OPTIONS }, () =>
    queueImageJob(deps.db, {
      workflowId: wf,
      kind: 'asset_look',
      projectId: r.projectId,
      prompt,
      pictures: refs,
    }),
  );
  const rounds = [
    ...row(deps.db, id).rounds,
    { note, prompt, job_ids: ids, ...(description && { description }) },
  ];
  update(deps.db, id, { rounds });
  deps.kick();
  return rounds.length;
}

type ViewSpec = (typeof BUILD_VIEWS)[BuildKind][number];

/** How a views workflow takes its prompt. */
type ViewStyle = {
  /** It edits the accepted picture (a scene_views / prop_views workflow), so it sees the look. */
  edit: boolean;
  /** It loads the Qwen-Image-Edit 2511 Multiple-Angles LoRA, which wants its own camera words. */
  angles: boolean;
};

const ANGLES_LORA = /multiple[-_ ]?angles/i;

/**
 * The prompt for one view. An edit workflow already sees the accepted picture, so it gets the
 * camera move first and no repeat of the look: restating the look (written for one wide,
 * front-on picture) and "unchanged" made the edit model hand back the same picture four
 * times. A plain picture workflow can't see the look, so it gets the look, then the camera.
 */
export function viewPrompt(
  kind: BuildKind,
  look: string,
  spec: Pick<ViewSpec, 'ask' | 'angle'>,
  style: ViewStyle,
  note = '',
) {
  const keep =
    kind === 'scene'
      ? 'Same place, same architecture, materials, colours, weather, time of day and light as the reference picture; fill in anything it did not show in the same style.'
      : kind === 'prop'
        ? 'Same object, same shape, materials, colours and markings as the reference picture. Plain background, even light.'
        : 'Same character as the reference picture. Plain background, even light.';
  const extra = note ? ` ${note}` : '';
  if (style.edit) {
    const lora = style.angles && spec.angle ? `<sks> ${spec.angle}\n\n` : '';
    return `${lora}New camera position: ${spec.ask}. The framing must clearly differ from the reference picture. ${keep}${extra}`;
  }
  return `${look}\n\nCamera: ${spec.ask}. ${keep}${extra}`;
}

/**
 * Workflow for one-at-a-time views: the kind's own views workflow (scene_views, prop_views)
 * when one is set, else the kind's picture workflow with the look as its reference.
 */
function viewWorkflowFor(db: Db, r: Row): { id: string; style: ViewStyle } {
  const d = defaultsFor(db, r);
  const views = r.kind === 'scene' ? d.scene_views : r.kind === 'prop' ? d.prop_views : null;
  if (!views) return { id: workflowFor(db, r), style: { edit: false, angles: false } };
  const w = db
    .select({ graph: workflows.graph })
    .from(workflows)
    .where(eq(workflows.id, views))
    .get();
  const files = w ? modelFiles(w.graph as ComfyGraph) : [];
  return { id: views, style: { edit: true, angles: files.some((f) => ANGLES_LORA.test(f)) } };
}

/** Picks a look and starts the views H3 needs to keep it the same in every shot. */
export function acceptLook(deps: BuilderDeps, id: string, jobId: string) {
  const r = row(deps.db, id);
  const round = r.rounds.find((x) => x.job_ids.includes(jobId));
  if (!round) throw notFound('Option');
  const look = outputRef(deps.db, jobId, 'look');
  const sheet = sheetWorkflowFor(deps.db, r);
  let views: Row['views'];
  if (sheet) {
    const job = queueImageJob(deps.db, {
      workflowId: sheet,
      kind: 'asset_view',
      projectId: r.projectId,
      prompt: round.prompt,
      pictures: [look, ...editRef(deps.db, r)],
    });
    views = SHEET_VIEWS.map((v) => ({ ...v, job_id: job, accepted: false }));
  } else {
    const wf = viewWorkflowFor(deps.db, r);
    views = BUILD_VIEWS[r.kind as BuildKind].map((v) => ({
      name: v.name,
      job_id: queueImageJob(deps.db, {
        workflowId: wf.id,
        kind: 'asset_view',
        projectId: r.projectId,
        prompt: viewPrompt(r.kind as BuildKind, round.prompt, v, wf.style),
        pictures: [look],
      }),
      accepted: false,
    }));
  }
  update(deps.db, id, {
    look: {
      job_id: jobId,
      prompt: round.prompt,
      ...(round.description && { description: round.description }),
    },
    views,
    log: [
      ...r.log,
      { you: true, text: `Accept option ${round.job_ids.indexOf(jobId) + 1}` },
      {
        you: false,
        text: 'Good. I’m making the views H3 needs to keep it the same in every shot. Accept each one, or tell me what’s off.',
      },
    ],
  });
  deps.kick();
  return getBuild(deps.db, id);
}

/** Goes back to choosing a look. */
export function dropLook(db: Db, id: string) {
  row(db, id);
  update(db, id, { look: null, views: [] });
  return getBuild(db, id);
}

export function remakeView(deps: BuilderDeps, id: string, name: string, note: string) {
  const r = row(deps.db, id);
  if (!r.look) throw conflict({ code: 'NO_LOOK', message: 'Accept a look first.' });
  const view = r.views.find((v) => v.name.toLowerCase() === name.toLowerCase());
  const look = outputRef(deps.db, r.look.job_id, 'look');
  if (view?.output) {
    // A sheet: one run makes every view that came from the same job.
    const sheet = sheetWorkflowFor(deps.db, r);
    if (!sheet) {
      throw badRequest({
        code: 'NO_WORKFLOW',
        message: 'Choose a default character views workflow in Settings first.',
      });
    }
    const job = queueImageJob(deps.db, {
      workflowId: sheet,
      kind: 'asset_view',
      projectId: r.projectId,
      prompt: note ? `${r.look.prompt}\n\n${note}` : r.look.prompt,
      pictures: [look, ...editRef(deps.db, r)],
    });
    update(deps.db, id, {
      views: r.views.map((v) =>
        v.job_id === view.job_id ? { ...v, job_id: job, accepted: false } : v,
      ),
    });
    deps.kick();
    return getBuild(deps.db, id);
  }
  const specs = BUILD_VIEWS[r.kind as BuildKind];
  // Builds made before a view was renamed keep their old names: match those by position.
  const spec =
    specs.find((v) => v.name.toLowerCase() === name.toLowerCase()) ??
    (view ? specs[r.views.indexOf(view)] : undefined);
  if (!spec || !view) throw notFound('View');
  const wf = viewWorkflowFor(deps.db, r);
  const job = queueImageJob(deps.db, {
    workflowId: wf.id,
    kind: 'asset_view',
    projectId: r.projectId,
    prompt: viewPrompt(r.kind as BuildKind, r.look.prompt, spec, wf.style, note),
    pictures: [look],
  });
  update(deps.db, id, {
    views: r.views.map((v) => (v === view ? { ...v, job_id: job, accepted: false } : v)),
  });
  deps.kick();
  return getBuild(deps.db, id);
}

export function acceptViews(db: Db, id: string, names: string[] | 'all') {
  const r = row(db, id);
  const dto = buildDto(db, r);
  const ready = new Set(dto.views.filter((v) => v.status === 'ready').map((v) => v.name));
  update(db, id, {
    views: r.views.map((v) =>
      (names === 'all' || names.includes(v.name)) && ready.has(v.name)
        ? { ...v, accepted: true }
        : v,
    ),
  });
  return getBuild(db, id);
}

/** Saves the look and its views to the library: a new asset, or a new version of the one edited. */
export function saveBuild(db: Db, id: string, addToProject: boolean) {
  const r = row(db, id);
  const dto = buildDto(db, r);
  const missing = [
    !dto.look && 'accept a look',
    (!dto.views.length || dto.views.some((v) => !v.accepted)) && 'accept every view',
    !r.name.trim() && 'give it a name',
  ].filter(Boolean);
  if (missing.length) {
    throw conflict({ code: 'BUILD_NOT_READY', message: `First ${missing.join(', ')}.` });
  }
  const look = outputRef(db, r.look!.job_id, r.name.trim());
  const blob = db.select().from(blobs).where(eq(blobs.sha256, look.sha256)).get()!;
  const file = { ...look, bytes: blob.bytes };
  const views = r.views.map((v) => ({
    name: v.name,
    sha256: outputRef(db, v.job_id, v.name, v.output).sha256,
  }));
  let assetId: string;
  let version: number;
  if (r.editAssetId) {
    const res = addVersion(db, r.editAssetId, r.kind, file);
    assetId = res.asset.id;
    version = res.asset.current_version;
  } else {
    const res = importAsset(db, {
      kind: r.kind as BuildKind,
      name: r.name.trim(),
      notes: '',
      projectId: addToProject && r.projectId ? r.projectId : undefined,
      file,
    });
    assetId = res.asset.id;
    version = res.asset.current_version;
  }
  db.update(assetVersions)
    .set({ views })
    .where(and(eq(assetVersions.assetId, assetId), eq(assetVersions.version, version)))
    .run();
  patchAsset(db, assetId, r.kind, {
    name: r.name.trim(),
    exact_words: r.exactWords,
    ...(r.look?.description && { notes: r.look.description }),
  });
  if (addToProject && r.projectId && r.editAssetId) {
    db.insert(projectAssets)
      .values({ projectId: r.projectId, assetId, version })
      .onConflictDoNothing()
      .run();
  }
  update(db, id, { savedAssetId: assetId });
  return { build: getBuild(db, id), asset: getAsset(db, assetId) };
}

// ---------- The builder chat ----------

const field = (about: string) => z.string().max(600).optional().describe(about);
/** What a character looks like, field by field; saved with the asset as its description. */
const CharacterDescription = z.object({
  identity: field('Who they are at a glance: age, build of person, role in the story'),
  face: field('Face shape, skin, eyes, distinctive marks, usual expression'),
  body: field('Height, build, posture'),
  hair: field('Colour, length, style, including how it looks from behind'),
  outfit: field('Every garment with colour, material and fit, layer by layer'),
  footwear: field('Shoes or boots, or barefoot'),
  headwear: field('Hat or other headwear, or none'),
  style: field('Rendering style: photoreal, animated, painterly, and so on'),
});
type CharacterDescription = z.infer<typeof CharacterDescription>;

const LABELS: Record<keyof CharacterDescription, string> = {
  identity: 'Identity',
  face: 'Face',
  body: 'Body',
  hair: 'Hair',
  outfit: 'Outfit',
  footwear: 'Footwear',
  headwear: 'Headwear',
  style: 'Style',
};

/** The description as plain lines, in a fixed order, leaving out empty fields. */
export function describeCharacter(d: CharacterDescription): string {
  return (Object.keys(LABELS) as (keyof CharacterDescription)[])
    .map((k) => (d[k]?.trim() ? `${LABELS[k]}: ${d[k]!.trim()}` : ''))
    .filter(Boolean)
    .join('\n');
}

const MakeLooks = z.object({
  prompt: z.string().min(1).max(6000).describe('The picture prompt for the image workflow'),
  note: z.string().max(200).describe('A few words on what this round tries, for the filmmaker'),
  description: CharacterDescription.optional().describe(
    'Characters only: the look field by field. The prompt must agree with it.',
  ),
});
const SetWords = z.object({ words: z.string().min(1).max(2000) });
const RemakeView = z.object({ view: z.string(), note: z.string().max(1000) });

const jsonSchema = (s: z.ZodType) => {
  const j = z.toJSONSchema(s) as Record<string, unknown>;
  delete j.$schema;
  return j as Anthropic.Beta.Messages.BetaTool['input_schema'];
};

const TOOLS: Anthropic.Beta.Messages.BetaTool[] = [
  {
    name: 'make_looks',
    description: `Makes ${OPTIONS} picture options on the pods from one prompt. They show to the filmmaker together; they pick one or ask for changes.`,
    input_schema: jsonSchema(MakeLooks),
  },
  {
    name: 'set_words',
    description:
      'Sets the exact words every shot prompt will repeat for this asset. Short, visual, specific. The filmmaker can edit them.',
    input_schema: jsonSchema(SetWords),
  },
  {
    name: 'remake_view',
    description: 'Makes one view of the accepted look again, with a change.',
    input_schema: jsonSchema(RemakeView),
  },
];

/** One message from the filmmaker; the builder may make pictures or set the words. */
export async function builderMessage(
  deps: BuilderDeps,
  id: string,
  text: string,
  attachments: Attachment[] = [],
) {
  const { db } = deps;
  const r0 = row(db, id);
  if (busy.has(id))
    throw conflict({ code: 'BUILD_BUSY', message: 'Still answering the last message.' });
  busy.add(id);
  try {
    const kind = r0.kind as BuildKind;
    const state = r0.look
      ? `\n[Look accepted. Views: ${buildDto(db, r0)
          .views.map((v) => `${v.name} ${v.accepted ? 'accepted' : v.status}`)
          .join(', ')}]`
      : r0.rounds.length
        ? `\n[${r0.rounds.length} rounds of options made so far]`
        : '';
    const messages = [...(r0.messages as MessageParam[])];
    const last = messages.at(-1);
    // Attachment blocks become real pictures, PDFs or text right before the call.
    const add = [
      { type: 'text', text: text + state },
      ...attachments.map(attachmentBlock),
    ] as unknown as Block[];
    if (last?.role === 'user') (last.content as Block[]).push(...add);
    else messages.push({ role: 'user', content: add });
    const shown = attachments.map((a) => ({ ...a, url: `/api/files/${a.sha256}` }));
    update(db, id, {
      messages,
      log: [...r0.log, { you: true, text, ...(shown.length && { attachments: shown }) }],
    });

    const sys = systemPrompt(db, PURPOSE[kind], {
      projectId: r0.projectId ?? undefined,
      extra: { 'asset.name': r0.name || '(not named yet)', 'asset.description': text },
    });
    const settings = getLlmSettings(db);
    for (let step = 0; step < MAX_STEPS; step++) {
      let msg;
      try {
        msg = await callModel(
          {
            db,
            llm: deps.llm,
            settings,
            purpose: PURPOSE[kind],
            promptVersion: sys.version,
            projectId: r0.projectId,
            buildId: id,
          },
          { max_tokens: 16000, system: sys.text, tools: TOOLS, messages },
        );
      } catch (e) {
        throw new HttpError(502, { code: 'LLM_FAILED', message: describeLlmError(e) });
      }
      if (msg.stop_reason === 'refusal') {
        const r = row(db, id);
        update(db, id, {
          log: [...r.log, { you: false, text: 'The model declined this request.' }],
        });
        break;
      }
      const content = (msg.content as unknown as Block[]).filter(
        (b) => msg.stop_reason !== 'max_tokens' || b.type !== 'tool_use',
      );
      if (content.length) messages.push({ role: 'assistant', content });
      const reply = textOf(msg).trim();
      const r = row(db, id);
      const log = [...r.log];
      if (reply) log.push({ you: false, text: reply });
      update(db, id, { messages, log });
      if (msg.stop_reason !== 'tool_use') break;

      const results: Block[] = [];
      for (const b of content) {
        if (b.type !== 'tool_use') continue;
        let out = '';
        let isError = false;
        try {
          if (b.name === 'make_looks') {
            const i = MakeLooks.parse(b.input);
            const desc = i.description ? describeCharacter(i.description) : '';
            const n = makeLooks(deps, id, i.prompt, i.note, desc || undefined);
            const cur = row(db, id);
            update(db, id, { log: [...cur.log, { you: false, text: '', round: n - 1 }] });
            out = `Round ${n}: ${OPTIONS} options are being made. The filmmaker sees them when they're done.`;
          } else if (b.name === 'set_words') {
            const i = SetWords.parse(b.input);
            update(db, id, { exactWords: i.words });
            out = 'Set. The filmmaker can edit them.';
          } else if (b.name === 'remake_view') {
            const i = RemakeView.parse(b.input);
            remakeView(deps, id, i.view, i.note);
            out = `Making the ${i.view} view again.`;
          } else throw new Error(`There is no tool ${b.name}.`);
        } catch (e) {
          isError = true;
          out =
            e instanceof z.ZodError
              ? `Invalid input: ${e.issues.map((x) => x.message).join('; ')}`
              : e instanceof HttpError
                ? ((e.detail as { message?: string }).message ?? e.message)
                : (e as Error).message;
        }
        results.push({
          type: 'tool_result',
          tool_use_id: b.id,
          content: out,
          ...(isError && { is_error: true }),
        });
      }
      messages.push({ role: 'user', content: results });
      update(db, id, { messages });
    }
  } finally {
    busy.delete(id);
  }
  return getBuild(db, id);
}
