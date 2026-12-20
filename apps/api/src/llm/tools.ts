import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import {
  LLM_SECTIONS,
  REWRITE_CODES,
  describeIssues,
  joinPromptSections,
  studioSections,
  type AssetNeed,
  type GuideCheck,
  type Shot,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { projectAssetList } from '../store/projects.js';
import { createShots, getShot, patchShot, setMaterials, shotDtos } from '../store/shots.js';
import { stageShots } from '../store/batches.js';
import { systemPrompt } from '../store/prompts.js';
import { checkShotPrompt, guideShot } from '../store/promptguide.js';
import { callModel, textOf, type CallContext } from './call.js';
import { createProposal, type NewProposal } from './proposals.js';

/** What a tool needs from the turn it runs in. */
export type ToolEnv = {
  db: Db;
  projectId: string;
  turnId: string;
  toolUseId: string;
  call: Omit<CallContext, 'purpose' | 'promptVersion' | 'onText'>;
  kick: () => void;
  onProposal: (p: ReturnType<typeof createProposal>) => void;
  onShotsChanged: () => void;
};

export class ToolError extends Error {}

type ToolOut = { result: string; label: string; needs?: AssetNeed[] };

type ToolDef<S extends z.ZodType> = {
  name: string;
  description: string;
  input: S;
  /** A short line for the step list, like "Added 3 shots". */
  run: (env: ToolEnv, input: z.infer<S>) => Promise<ToolOut>;
};
const tool = <S extends z.ZodType>(d: ToolDef<S>) => d as unknown as ToolDef<z.ZodType>;

const ShotCode = z.string().min(1).describe('The shot code, like S2-C3');
const Names = z.array(z.string()).max(12);

// ---------- Helpers ----------

function findShot(db: Db, projectId: string, code: string): Shot {
  const all = shotDtos(db, projectId);
  const c = code.trim().toLowerCase();
  const s = all.find((x) => x.code.toLowerCase() === c || x.id === code.trim());
  if (!s) {
    throw new ToolError(
      `No shot ${code}. Shots: ${all.map((x) => x.code).join(', ') || 'none yet'}.`,
    );
  }
  return s;
}

function resolveRefs(db: Db, projectId: string, pictures: string[], voices: string[]) {
  const assets = projectAssetList(db, projectId).filter((x) => x.kind !== 'music');
  const find = (name: string, voice: boolean) => {
    const a = assets.find(
      (x) => x.name.toLowerCase() === name.trim().toLowerCase() && (x.kind === 'voice') === voice,
    );
    if (!a) {
      const have = assets.filter((x) => (x.kind === 'voice') === voice).map((x) => x.name);
      throw new ToolError(
        `${name} is not a ${voice ? 'voice' : 'character, place or prop'} in this project. ` +
          `Available: ${have.join(', ') || 'none'}. Call request_assets so the filmmaker can build it first.`,
      );
    }
    return { asset_id: a.asset_id, role: voice ? ('voice' as const) : ('picture' as const) };
  };
  if (pictures.length > 9) throw new ToolError('H3 takes at most 9 pictures.');
  if (voices.length > 3) throw new ToolError('H3 takes at most 3 voices.');
  if (voices.length && !pictures.length)
    throw new ToolError('A voice needs at least one picture ref.');
  return [...pictures.map((n) => find(n, false)), ...voices.map((n) => find(n, true))];
}

const refNames = (s: Shot) => ({
  pictures: s.refs.filter((r) => r.role === 'picture').map((r) => r.name),
  voices: s.refs.filter((r) => r.role === 'voice').map((r) => r.name),
});

function describeShot(s: Shot) {
  const r = refNames(s);
  return [
    `${s.code} ${s.title} (${s.duration_s}s, ${s.status})${s.part ? ` part: ${s.part}` : ''}`,
    `Description: ${s.description || '(none)'}`,
    `Pictures: ${r.pictures.join(', ') || '(none)'}`,
    `Voices: ${r.voices.join(', ') || '(none)'}`,
    `Prompt: ${s.prompt_sections ? joinPromptSections(s.prompt_sections) : '(not written)'}`,
  ].join('\n');
}

const propose = (env: ToolEnv, p: Omit<NewProposal, 'projectId' | 'turnId'>) => {
  const created = createProposal(env.db, { ...p, projectId: env.projectId, turnId: env.turnId });
  env.onProposal(created);
  return created;
};

const PromptOut = z.object(
  Object.fromEntries(LLM_SECTIONS.map((k) => [k, z.string()])) as Record<
    (typeof LLM_SECTIONS)[number],
    z.ZodString
  >,
);

export type WrittenPrompt = {
  sections: Record<string, string>;
  check: GuideCheck;
  /** True when the first try broke the guide and was written again. */
  rewritten: boolean;
};

const needsRewrite = (c: GuideCheck) =>
  [...c.problems, ...c.warnings].some((i) => REWRITE_CODES.has(i.code));

/**
 * Writes a shot's H3 prompt in the guide's layout. The studio writes the reference map and
 * identity from the shot's refs; the model writes action, camera, look, sound and negatives.
 * If the model's part breaks the guide, it gets the list and one more try.
 */
export async function writePromptSections(
  env: Pick<ToolEnv, 'db' | 'projectId' | 'call'>,
  shot: Shot,
  notes: string,
): Promise<WrittenPrompt> {
  const sys = systemPrompt(env.db, 'shot_prompt', {
    projectId: env.projectId,
    shotId: shot.id,
  });
  const schema = z.toJSONSchema(PromptOut) as Record<string, unknown>;
  delete schema.$schema;
  const studio = studioSections(guideShot(env.db, shot));
  const ask = `Write the prompt for ${shot.code}.${notes ? `\n\nNotes: ${notes}` : ''}`;
  const once = async (messages: { role: 'user' | 'assistant'; content: string }[]) => {
    const msg = await callModel(
      { ...env.call, purpose: 'shot_prompt', promptVersion: sys.version, shotId: shot.id },
      {
        max_tokens: 16000,
        system: sys.text,
        messages,
        output_config: { format: { type: 'json_schema', schema } },
      },
    );
    if (msg.stop_reason === 'refusal') throw new ToolError('The model declined to write it.');
    if (msg.stop_reason === 'max_tokens') throw new ToolError('The prompt was cut off.');
    const raw = textOf(msg) || '{}';
    const parsed = PromptOut.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new ToolError('The prompt came back in the wrong shape.');
    const sections: Record<string, string> = { ...studio, ...parsed.data };
    return { raw, sections, check: checkShotPrompt(env.db, shot, sections) };
  };
  const first = await once([{ role: 'user', content: ask }]);
  if (!needsRewrite(first.check)) return { ...first, rewritten: false };
  const second = await once([
    { role: 'user', content: ask },
    { role: 'assistant', content: first.raw },
    {
      role: 'user',
      content: `That breaks the studio's prompt guide:\n${describeIssues(first.check)}\n\nWrite all five sections again with these fixed. Change nothing else.`,
    },
  ]);
  return { ...second, rewritten: true };
}

/** A step-list suffix like " (fixed on a rewrite, 2 guide warnings)", or nothing when clean. */
function guideLabel(w: WrittenPrompt): string {
  const bits: string[] = [];
  if (w.rewritten) bits.push('fixed on a rewrite');
  const p = w.check.problems.length;
  const n = w.check.warnings.length;
  if (p) bits.push(`${p} guide problem${p === 1 ? '' : 's'}`);
  if (n) bits.push(`${n} guide warning${n === 1 ? '' : 's'}`);
  return bits.length ? ` (${bits.join(', ')})` : '';
}

/** A short note on what the guide found, for the step list and the Director. */
export function guideNote(w: WrittenPrompt): string {
  const { problems, warnings } = w.check;
  const parts: string[] = [];
  if (w.rewritten) parts.push('It broke the prompt guide on the first try and was written again.');
  if (problems.length)
    parts.push(
      `It still has ${problems.length} problem${problems.length === 1 ? '' : 's'} that will keep it out of a batch:\n${describeIssues({ problems, warnings: [] })}`,
    );
  if (warnings.length)
    parts.push(`Prompt guide warnings:\n${describeIssues({ problems: [], warnings })}`);
  return parts.length ? ` ${parts.join(' ')}` : ' It passes the prompt guide.';
}

// ---------- Tools ----------

export const TOOLS = [
  tool({
    name: 'get_storyboard',
    description:
      'Lists every shot in order with its code, title, length, status, refs and whether it has a prompt. Use before planning changes.',
    input: z.object({}),
    run: async (env) => {
      const all = shotDtos(env.db, env.projectId);
      const lines = all.map((s) => {
        const r = refNames(s);
        return `${s.code} | ${s.title} | ${s.duration_s}s | ${s.status} | part ${s.part || '-'} | pictures: ${r.pictures.join(', ') || '-'} | voices: ${r.voices.join(', ') || '-'} | prompt: ${s.prompt_sections ? 'yes' : 'no'}`;
      });
      return { result: lines.join('\n') || 'No shots yet.', label: 'Read the storyboard' };
    },
  }),
  tool({
    name: 'get_shot',
    description: 'Reads one shot in full: description, refs and its H3 prompt.',
    input: z.object({ shot: ShotCode }),
    run: async (env, i) => {
      const s = findShot(env.db, env.projectId, i.shot);
      return { result: describeShot(s), label: `Read ${s.code}` };
    },
  }),
  tool({
    name: 'add_shots',
    description:
      'Adds new shots to the storyboard, applied straight away. Each shot is 4 to 15 whole seconds with one clear action beat. Pictures and voices are asset names from the project, in the order they should load.',
    input: z.object({
      after: ShotCode.optional().describe('Insert after this shot; leave out to add at the end'),
      shots: z
        .array(
          z.object({
            part: z.string().max(200).default('').describe('The part or scene this belongs to'),
            title: z.string().min(1).max(300),
            description: z.string().max(20000),
            duration_s: z.number().int().min(4).max(15),
            pictures: Names.default([]),
            voices: Names.default([]),
          }),
        )
        .min(1)
        .max(40),
    }),
    run: async (env, i) => {
      const after = i.after ? findShot(env.db, env.projectId, i.after).id : undefined;
      const refs = i.shots.map((s) => resolveRefs(env.db, env.projectId, s.pictures, s.voices));
      const { shots } = createShots(env.db, env.projectId, {
        request_id: `${env.turnId}:${env.toolUseId}`,
        after_shot_id: after,
        shots: i.shots.map((s) => ({
          part: s.part,
          title: s.title,
          description: s.description,
          duration_s: s.duration_s,
        })),
      });
      shots.forEach((s, n) => {
        if (refs[n]!.length)
          setMaterials(env.db, s.id, { expected_revision: s.revision, refs: refs[n]! });
      });
      env.onShotsChanged();
      const codes = shotDtos(env.db, env.projectId)
        .filter((s) => shots.some((x) => x.id === s.id))
        .map((s) => s.code);
      return {
        result: `Added ${codes.join(', ')}.`,
        label: `Added ${shots.length} ${shots.length === 1 ? 'shot' : 'shots'}`,
      };
    },
  }),
  tool({
    name: 'revise_shot',
    description:
      'Suggests new title, description, length or part for an existing shot. The filmmaker sees your version next to theirs and chooses; nothing changes until they accept. Give a one-line reason.',
    input: z.object({
      shot: ShotCode,
      title: z.string().min(1).max(300).optional(),
      description: z.string().max(20000).optional(),
      duration_s: z.number().int().min(4).max(15).optional(),
      part: z.string().max(200).optional(),
      reason: z.string().max(500),
    }),
    run: async (env, i) => {
      const s = findShot(env.db, env.projectId, i.shot);
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const k of ['title', 'description', 'duration_s', 'part'] as const) {
        if (i[k] !== undefined && i[k] !== s[k]) {
          before[k] = s[k];
          after[k] = i[k];
        }
      }
      if (!Object.keys(after).length) throw new ToolError('That is what the shot already says.');
      const p = propose(env, {
        shotId: s.id,
        kind: 'revise_shot',
        reason: i.reason,
        before,
        after,
        baseRevision: s.revision,
      });
      return {
        result: `Proposed ${p.id} for ${s.code}. The filmmaker will accept or keep theirs.`,
        label: `Suggested a change to ${s.code}`,
      };
    },
  }),
  tool({
    name: 'set_refs',
    description:
      'Suggests the Picture refs (up to 9, in load order) and voices (up to 3) for an existing shot, by asset name. The filmmaker accepts or keeps theirs.',
    input: z.object({
      shot: ShotCode,
      pictures: Names,
      voices: Names.default([]),
      reason: z.string().max(500),
    }),
    run: async (env, i) => {
      const s = findShot(env.db, env.projectId, i.shot);
      const refs = resolveRefs(env.db, env.projectId, i.pictures, i.voices);
      const p = propose(env, {
        shotId: s.id,
        kind: 'set_refs',
        reason: i.reason,
        before: refNames(s),
        after: { pictures: i.pictures, voices: i.voices, refs },
        baseRevision: s.revision,
      });
      return { result: `Proposed ${p.id} for ${s.code}.`, label: `Suggested refs for ${s.code}` };
    },
  }),
  tool({
    name: 'write_prompt',
    description:
      'Writes the structured H3 prompt for a shot from its description and refs. A first prompt is saved straight away; replacing one the shot already has becomes a suggestion.',
    input: z.object({
      shot: ShotCode,
      notes: z.string().max(4000).default('').describe('Anything the writer should stress'),
    }),
    run: async (env, i) => {
      const s = findShot(env.db, env.projectId, i.shot);
      const written = await writePromptSections(env, s, i.notes);
      const sections = written.sections;
      const chars = joinPromptSections(sections).length;
      const noRefs = !s.refs.some((r) => r.role === 'picture')
        ? ' The shot has no Picture refs: if it shows a character, place or prop that is not in the project, call request_assets.'
        : '';
      const warn =
        (chars > 7000 ? ` It is ${chars} characters, over H3's 7,000.` : '') +
        noRefs +
        guideNote(written);
      const has = s.prompt_sections && Object.values(s.prompt_sections).some((v) => v.trim());
      if (!has) {
        patchShot(env.db, s.id, { expected_revision: s.revision, prompt_sections: sections });
        env.onShotsChanged();
        return {
          result: `Saved the prompt for ${s.code} (${chars} characters).${warn}`,
          label: `Wrote the prompt for ${s.code}${guideLabel(written)}`,
        };
      }
      const p = propose(env, {
        shotId: s.id,
        kind: 'set_prompt',
        reason: i.notes || 'A new prompt',
        before: { prompt_sections: s.prompt_sections },
        after: { prompt_sections: sections },
        baseRevision: s.revision,
      });
      return {
        result: `Proposed ${p.id}: a new prompt for ${s.code} (${chars} characters).${warn}`,
        label: `Suggested a new prompt for ${s.code}${guideLabel(written)}`,
      };
    },
  }),
  tool({
    name: 'request_assets',
    description:
      "Asks the filmmaker to build characters, places or props that shots need but the project doesn't have. Each one shows as a button that opens the asset builder with your description filled in. Call it instead of writing a prompt or picking refs that would leave an identity unlocked.",
    input: z.object({
      needs: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(200),
            kind: z.enum(['character', 'scene', 'prop']).describe('scene means a place'),
            description: z
              .string()
              .max(2000)
              .describe(
                'What it looks like, for the asset builder: age, build, clothes, materials, light',
              ),
            shots: z.array(ShotCode).max(500).default([]),
          }),
        )
        .min(1)
        .max(12),
    }),
    run: async (env, i) => {
      const have = new Set(
        projectAssetList(env.db, env.projectId).map((a) => a.name.trim().toLowerCase()),
      );
      const needs = i.needs.filter((n) => !have.has(n.name.trim().toLowerCase()));
      const already = i.needs.length - needs.length;
      if (!needs.length)
        throw new ToolError('All of those are already in the project. Use them as refs.');
      const n = needs.length;
      return {
        result:
          `Asked the filmmaker to build ${needs.map((x) => x.name).join(', ')}. ` +
          'Wait for them before writing prompts that depend on these.' +
          (already ? ` ${already} named were already in the project.` : ''),
        label: `${n} ${n === 1 ? 'asset needs' : 'assets need'} building first`,
        needs,
      };
    },
  }),
  tool({
    name: 'stage_render',
    description:
      "Stages shots into the project's next batch, after the same checks a render runs. Nothing renders until the filmmaker sends the batch from Render, so staging costs nothing. Shots that fail a check come back with the reason.",
    input: z.object({ shots: z.array(ShotCode).min(1).max(500) }),
    run: async (env, i) => {
      const ids = i.shots.map((c) => findShot(env.db, env.projectId, c).id);
      const r = stageShots(env.db, env.projectId, { shot_ids: ids });
      env.onShotsChanged();
      const codes = new Map(r.batch.jobs.map((j) => [j.shot_id, j.shot_code]));
      const staged = ids
        .filter((id) => !r.skipped.some((s) => s.shot_id === id))
        .map((id) => codes.get(id));
      const skipped = r.skipped.map(
        (s) => `${s.code}: ${s.problems.map((p) => p.message).join(' ')}`,
      );
      return {
        result: [
          staged.length
            ? `Staged ${staged.join(', ')} in Batch ${r.batch.number} (${r.batch.counts.staged} staged in all). The filmmaker sends it from Render.`
            : 'Nothing was staged.',
          ...(skipped.length ? [`Left out: ${skipped.join(' | ')}`] : []),
        ].join('\n'),
        label: staged.length
          ? `Staged ${staged.length} shot${staged.length === 1 ? '' : 's'} in Batch ${r.batch.number}`
          : 'Could not stage the shots',
      };
    },
  }),
];

export const TOOL_PARAMS: Anthropic.Beta.Messages.BetaTool[] = TOOLS.map((t) => {
  const schema = z.toJSONSchema(t.input, { io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: t.name,
    description: t.description,
    input_schema: schema as Anthropic.Beta.Messages.BetaTool['input_schema'],
    eager_input_streaming: true,
  };
});

/** Runs one tool call. Bad input and refused changes come back as error results. */
export async function runTool(
  env: ToolEnv,
  name: string,
  input: unknown,
): Promise<ToolOut & { ok: boolean }> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return { result: `There is no tool ${name}.`, label: name, ok: false };
  const parsed = t.input.safeParse(input);
  if (!parsed.success) {
    return {
      result: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      label: `Tried ${name}`,
      ok: false,
    };
  }
  try {
    return { ...(await t.run(env, parsed.data)), ok: true };
  } catch (e) {
    if (e instanceof ToolError) return { result: e.message, label: `Tried ${name}`, ok: false };
    if (e instanceof HttpError) {
      const d = e.detail as { message?: string } | string;
      return {
        result: typeof d === 'string' ? d : (d.message ?? e.message),
        label: `Tried ${name}`,
        ok: false,
      };
    }
    throw e;
  }
}

export { getShot };
