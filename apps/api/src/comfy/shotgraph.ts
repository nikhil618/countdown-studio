import type { ComfyGraph } from './graph.js';
import { wireGuide } from './guide.js';
import { wireTakes, type HeldTakes } from './joins.js';
import { applyMapping, type Mapping, type RunInputs } from './mapping.js';
import { wireDraft, wireSpeed } from './speed.js';
import { wireUpscale, type UpscaleParts } from './upscale.js';

/** The graph a shot render or an upscale sends: its workflow with the studio's own nodes put in. */
export function shotGraph(
  w: { graph: ComfyGraph; mapping: Mapping },
  values: RunInputs,
  o: {
    /** The blockout's name on the pod. */
    guide?: string;
    /** The speed LoRA's name on the pod, for a draft. */
    lora?: string;
    sparse?: boolean;
    vae?: string | null;
    save: boolean;
    held?: HeldTakes;
    upscale?: UpscaleParts;
  },
): ComfyGraph {
  const filled = wireGuide(applyMapping(w.graph, w.mapping, values), o.guide);
  const quick = wireSpeed(wireDraft(filled, o.lora), { sparse: o.sparse, vae: o.vae });
  const graph = wireTakes(quick, { save: o.save, held: o.upscale ? null : o.held });
  return o.upscale ? wireUpscale(graph, o.upscale) : graph;
}
