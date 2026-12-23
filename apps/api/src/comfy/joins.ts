import { JOIN_FRAMES } from '@studio/shared';
import type { EndTake, StartTake } from '../db/schema.js';
import { isLink, type ComfyGraph } from './graph.js';

/** The studio's own ComfyUI nodes (pod/countdown_continuity), added to H3 workflows as sent. */
export const HOLD_CLASS = 'CountdownHoldEnds';
export const SAVE_CLASS = 'CountdownSaveTake';
export const STUDIO_NODES = [HOLD_CLASS, SAVE_CLASS];
const HOLD_ID = 'studio_hold';
export const SAVE_ID = 'studio_save';

const H3_LATENTS = new Set([
  'MiniMaxH3ReferenceToVideo',
  'MiniMaxH3ImageToVideo',
  'EmptyMiniMaxH3LatentAV',
]);

/** The one sampler that starts from H3's empty latent, or undefined for any other workflow. */
export function h3Sampler(graph: ComfyGraph): string | undefined {
  const found = Object.entries(graph).filter(([, n]) => {
    const from = n.inputs.latent_image;
    return isLink(from) && H3_LATENTS.has(graph[from[0]]?.class_type ?? '');
  });
  return found.length === 1 ? found[0]![0] : undefined;
}

export type HeldTakes = {
  start?: Pick<StartTake, 'drop' | 'sound'> & { name: string };
  end?: Pick<EndTake, 'skip'> & { name: string };
};

/**
 * A copy of an H3 graph that saves its take data and holds the given takes at its ends. Any
 * other graph comes back as it is.
 */
export function wireTakes(
  graph: ComfyGraph,
  o: { save: boolean; held?: HeldTakes | null },
): ComfyGraph {
  const id = h3Sampler(graph);
  if (!id) return graph;
  const g = structuredClone(graph);
  const { start, end } = o.held ?? {};
  if (start || end) {
    g[HOLD_ID] = {
      class_type: HOLD_CLASS,
      inputs: {
        latent: g[id]!.inputs.latent_image,
        ...(start && { start_take: start.name, start_drop: start.drop, start_sound: start.sound }),
        ...(end && { end_take: end.name, end_skip: end.skip }),
      },
      _meta: { title: 'Hold the joined takes' },
    };
    g[id]!.inputs.latent_image = [HOLD_ID, 0];
  }
  if (o.save)
    g[SAVE_ID] = {
      class_type: SAVE_CLASS,
      inputs: { latent: [id, 0], filename_prefix: 'studio/take' },
      _meta: { title: 'Save take data' },
    };
  return g;
}

/** A held run has to land on H3's own steps, which clips of 17n + 5 frames do. */
export const canHold = (frames: number | undefined) =>
  frames !== undefined && frames % 17 === JOIN_FRAMES % 17;
