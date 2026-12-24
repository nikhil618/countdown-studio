import type { ComfyGraph } from './graph.js';
import { isLink } from './graph.js';
import { h3Sampler } from './joins.js';

const REFERENCE = 'MiniMaxH3ReferenceToVideo';
/** H3 takes this many reference videos. */
const MAX_VIDEOS = 3;
const VIDEO = /^ref_videos\.ref_video_(\d+)$/;

/** Where a workflow takes a guide video: its H3 node, and the slot after the videos it has. */
function guideSlot(graph: ComfyGraph) {
  const id = h3Sampler(graph);
  const from = id && graph[id]!.inputs.latent_image;
  const node = isLink(from) ? from[0] : undefined;
  if (!node || graph[node]?.class_type !== REFERENCE) return undefined;
  const used = Object.entries(graph[node].inputs).filter(([k, v]) => VIDEO.test(k) && isLink(v));
  if (used.length >= MAX_VIDEOS) return undefined;
  const last = Math.max(-1, ...used.map(([k]) => Number(VIDEO.exec(k)![1])));
  // H3 numbers the videos it gets from 1, in order.
  return { node, key: `ref_videos.ref_video_${last + 1}`, tag: used.length + 1 };
}

/** The number the prompt calls a guide video by in this workflow, or undefined if it takes none. */
export const guideTag = (graph: ComfyGraph) => guideSlot(graph)?.tag;

/** A copy of an H3 graph that also gets the blockout as a reference video. */
export function wireGuide(graph: ComfyGraph, file: string | undefined): ComfyGraph {
  const slot = file && guideSlot(graph);
  if (!slot) return graph;
  const g = structuredClone(graph);
  g.studio_guide = {
    class_type: 'LoadVideo',
    inputs: { file },
    _meta: { title: 'Load the blockout' },
  };
  g.studio_guide_frames = {
    class_type: 'GetVideoComponents',
    inputs: { video: ['studio_guide', 0] },
    _meta: { title: 'The blockout’s frames' },
  };
  g[slot.node]!.inputs[slot.key] = ['studio_guide_frames', 0];
  return g;
}
