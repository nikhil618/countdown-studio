import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { cast, stage, tidy } from '@studio/blockout';
import { BlockoutScene, SIZE_PRESETS, type FrameShape, type Shot } from '@studio/shared';
import type { Db } from '../db/index.js';
import type { BlockoutInfo } from '../db/schema.js';
import { callModel, textOf } from '../llm/call.js';
import { getLlmSettings, type ClientFactory } from '../llm/settings.js';
import { ToolError } from '../llm/tools.js';
import { systemPrompt } from '../store/prompts.js';
import { checkStage, smallFaces } from './check.js';
import { blockoutBrief, cameraWords } from './words.js';

/** The size shots of this shape are rendered at unless another is chosen. */
const renderSize = (shape: string) => SIZE_PRESETS[shape as FrameShape][0]!;

/** The size a blockout is drawn at: the film's shape, in H3's steps of 32. */
export function drawSize(shape: string, long = 896) {
  const { width, height } = renderSize(shape);
  const k = long / Math.max(width, height);
  const step = (n: number) => Math.round((n * k) / 32) * 32;
  return { w: step(width), h: step(height) };
}

/** Tidies a scene, looks for what is wrong with it, and says what it shows. */
export function readScene(written: BlockoutScene, seconds: number, shape: string) {
  const { scene, unknown } = tidy(written, seconds);
  const st = stage(scene, seconds);
  const notes = [...unknown, ...checkStage(st, drawSize(shape))];
  const info: BlockoutInfo = {
    summary: scene.summary.trim(),
    camera: cameraWords(st),
    cast: cast(scene).map(({ name, color, hex }) => ({ name, color, hex })),
    notes,
    tips: smallFaces(st, renderSize(shape)),
    brief: blockoutBrief(st, scene.summary.trim()),
  };
  return { scene, info, st };
}

/** The same scene over another length: everything keeps its place in it. */
export function retime(scene: BlockoutScene, from: number, to: number): BlockoutScene {
  const k = to / from;
  const marks = <M extends { t: number }>(x: M[]) => x.map((m) => ({ ...m, t: m.t * k }));
  return {
    ...scene,
    people: scene.people.map((p) => ({ ...p, marks: marks(p.marks) })),
    things: scene.things.map((p) => ({ ...p, marks: marks(p.marks) })),
    camera: {
      ...scene.camera,
      moves: scene.camera.moves.map((m) => ({ ...m, from: m.from * k, to: m.to * k })),
    },
  };
}

const TRIES = 2;

/**
 * Has the model write a shot's scene. A scene that comes back broken, or that the checks find
 * something wrong in, is written once more with the list; the better of the two is kept.
 */
export async function writeScene(
  deps: { db: Db; llm: ClientFactory },
  shot: Shot,
  o: { request: string; shape: string; current?: BlockoutScene; signal: AbortSignal },
) {
  const sys = systemPrompt(deps.db, 'blockout', {
    projectId: shot.project_id,
    shotId: shot.id,
    extra: { request: o.request || '(nothing more: stage what the shot says)' },
  });
  const schema = z.toJSONSchema(BlockoutScene) as Record<string, unknown>;
  delete schema.$schema;
  const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [
    {
      role: 'user',
      content: o.current
        ? `Change this blockout of ${shot.code} as asked: ${o.request}\n\nKeep everything else exactly as it is. Give the whole scene back.\n\nThe scene now:\n${JSON.stringify(o.current)}`
        : `Write the blockout of ${shot.code} now.`,
    },
  ];
  let best: ReturnType<typeof readScene> | undefined;
  for (let n = 1; n <= TRIES; n++) {
    const msg = await callModel(
      {
        ...{ db: deps.db, llm: deps.llm, settings: getLlmSettings(deps.db) },
        ...{ purpose: 'blockout', promptVersion: sys.version, signal: o.signal },
        ...{ projectId: shot.project_id, shotId: shot.id },
      },
      {
        max_tokens: 32000,
        system: sys.text,
        messages,
        output_config: { format: { type: 'json_schema', schema } },
      },
    );
    if (msg.stop_reason === 'refusal') throw new ToolError('The model declined to write it.');
    const raw = textOf(msg);
    let wrong: string;
    const read = parseScene(raw);
    if (msg.stop_reason === 'max_tokens') wrong = 'The answer was cut off. Use fewer pieces.';
    else if (typeof read === 'string') wrong = read;
    else {
      const got = readScene(read, shot.duration_s, o.shape);
      if (!best || got.info.notes.length < best.info.notes.length) best = got;
      if (!got.info.notes.length) break;
      wrong = got.info.notes.map((x) => `- ${x}`).join('\n');
    }
    messages.push(
      { role: 'assistant', content: raw || '{}' },
      {
        role: 'user',
        content: `The studio checked it and found:\n${wrong}\n\nWrite the whole scene again with these fixed. Change nothing else.`,
      },
    );
  }
  if (!best)
    throw new ToolError(
      'The model didn’t give a scene the studio can draw. Try again, or pick another model in Settings.',
    );
  return best;
}

/** A scene, or what is wrong with the answer. */
function parseScene(raw: string): BlockoutScene | string {
  let data: unknown;
  try {
    // Some models wrap their answer in a code fence.
    data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    return 'It is not valid JSON.';
  }
  const r = BlockoutScene.safeParse(data);
  if (!r.success)
    return r.error.issues
      .slice(0, 12)
      .map((i) => `- ${i.path.join('.')}: ${i.message}`)
      .join('\n');
  if (!r.data.set.length && !r.data.people.length && !r.data.things.length)
    return 'The scene is empty.';
  return r.data;
}
