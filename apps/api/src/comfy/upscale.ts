import type { jobs, TakeFile } from '../db/schema.js';
import { type ComfyGraph, isLink } from './graph.js';
import { choices, putInModel, sampling, type ObjectInfo } from './h3.js';
import { h3Vaes, READ_CLASS } from './joins.js';

/** The studio's own nodes that read a take and hold its sound while it is drawn bigger. */
export const LOAD_CLASS = 'CountdownLoadTake';
export const REFINE_CLASS = 'CountdownRefineTake';
/** ComfyUI's own, 0.44 and later. */
const LOADER_CLASS = 'LatentUpscaleModelLoader';
const UPSCALE_CLASS = 'MiniMaxH3LatentUpscaleWithModel';
const WINDOWS_CLASS = 'MiniMaxH3ContextWindows';
export const UPSCALE_CORE = [LOADER_CLASS, UPSCALE_CLASS, WINDOWS_CLASS];
export const UPSCALE_STUDIO = [LOAD_CLASS, REFINE_CLASS];
// ComfyUI reads the 3D model; the 2D one needs another node.
const MODEL = /minimax_h3_latent_upscaler_3d[^\\/]*\.(safetensors|pth)$/i;
const START_LATE = ['SamplerCustomAdvanced', 'SamplerCustom', 'KSampler', 'KSamplerAdvanced'];

/** The share of the schedule that is skipped. More of it redrawn changes faces and moves lips. */
const SKIP = 7 / 8;
/** H3 clips longer than this are drawn in overlapping parts, or a 32 GB card runs out of memory. */
const WINDOW = { context_length: 124, context_overlap: 39 };

/** What a pod has for upscaling, and what it lacks. */
export function upscaleParts(info: ObjectInfo) {
  const upscaler = choices(info, LOADER_CLASS, 'model_name').find((f) => MODEL.test(f)) ?? null;
  const has = (c: string) => !!info[c];
  const upscale_lacks = !UPSCALE_CORE.every(has)
    ? ('comfyui' as const)
    : !UPSCALE_STUDIO.every(has)
      ? ('studio_nodes' as const)
      : upscaler
        ? null
        : ('model' as const);
  return { upscaler, upscale_lacks };
}

/** Can the studio start this workflow's sampler late? */
export function canUpscale(graph: ComfyGraph): boolean {
  const s = sampling(graph);
  return !!s?.steps && START_LATE.includes(s.sampler.class_type);
}

/** The step an upscale starts from: at least the last one is always drawn. */
export const startStep = (steps: number) =>
  Math.max(0, Math.min(steps - 1, Math.round(steps * SKIP)));

export type UpscaleParts = {
  /** The upscale model's name on the pod. */
  model: string;
  width: number;
  height: number;
  frames: number;
  /** The take, by its name on the pod. `clip`: it is a video, not saved data. */
  take: { name: string; clip?: true };
  /** Bigger copies of the takes it is joined to, whose shared frames it keeps. */
  start?: { name: string; drop: number };
  end?: { name: string; skip: number };
};

/**
 * A copy of an H3 graph that draws a finished take bigger instead of making a new one. The graph
 * has the take's prompt, pictures and seed, and the new size. The take's data goes through the
 * upscale model, then the sampler does only the end of its schedule on it, with the sound held.
 */
export function wireUpscale(graph: ComfyGraph, o: UpscaleParts): ComfyGraph {
  if (!canUpscale(graph)) return graph;
  const g =
    o.frames > WINDOW.context_length
      ? putInModel(graph, 'studio_windows', 'Draw it in parts', WINDOWS_CLASS, {
          ...WINDOW,
          fuse_method: 'pyramid',
          freenoise: false,
          split_conds_to_windows: false,
        })
      : structuredClone(graph);
  const { id, sampler, steps } = sampling(g)!;
  const node = (key: string, class_type: string, title: string, inputs: object) => {
    g[key] = { class_type, inputs: { ...inputs }, _meta: { title } };
    return [key, 0];
  };
  const take = o.take.clip
    ? node('studio_take', READ_CLASS, 'Read the finished take', {
        ...{ clip: o.take.name, ...h3Vaes(graph) },
        ...{ start: 0, frames: o.frames },
      })
    : node('studio_take', LOAD_CLASS, 'Load the take', { take: o.take.name });
  const bigger = node('studio_upscale', UPSCALE_CLASS, 'Upscale the take', {
    model: node('studio_upscaler', LOADER_CLASS, 'Load the upscale model', { model_name: o.model }),
    ...{ samples: take, width: o.width, height: o.height },
  });
  sampler.inputs.latent_image = node('studio_refine', REFINE_CLASS, 'Hold the take’s sound', {
    ...{ latent: sampler.inputs.latent_image, take_latent: bigger },
    ...(o.start && { start_take: o.start.name, start_drop: o.start.drop }),
    ...(o.end && { end_take: o.end.name, end_skip: o.end.skip }),
  });
  const from = startStep(steps!.inputs.steps as number);
  if (isLink(sampler.inputs.sigmas)) {
    node('studio_late', 'SplitSigmas', 'Only the last steps', {
      ...{ sigmas: sampler.inputs.sigmas, step: from },
    });
    sampler.inputs.sigmas = ['studio_late', 1];
    return g;
  }
  // The same schedule from a later step. A KSampler's denoise would stretch it instead.
  const { seed, denoise: _, ...rest } = sampler.inputs;
  g[id] = {
    ...sampler,
    class_type: 'KSamplerAdvanced',
    inputs: {
      ...rest,
      ...(seed !== undefined && { noise_seed: seed }),
      ...{ add_noise: 'enable', start_at_step: from, end_at_step: 10000 },
      return_with_leftover_noise: 'disable',
    },
  };
  return g;
}

/** What an upscale job is made from, by the names its files have on the pod. */
export async function namedUpscale(
  j: Pick<typeof jobs.$inferSelect, 'inputs' | 'width' | 'height' | 'frames'>,
  model: string | null,
  nameOf: (f: TakeFile) => string | Promise<string>,
): Promise<UpscaleParts | undefined> {
  const u = j.inputs.upscale;
  if (!u || !model) return undefined;
  return {
    ...{ model, width: j.width, height: j.height, frames: j.frames ?? 0 },
    take: { name: await nameOf(u.file), ...(u.clip && { clip: u.clip }) },
    ...(u.start && { start: { name: await nameOf(u.start.file), drop: u.start.drop } }),
    ...(u.end && { end: { name: await nameOf(u.end.file), skip: u.end.skip } }),
  };
}
