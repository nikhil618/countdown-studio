import type { ComfyGraph } from './graph.js';
import { isLink } from './graph.js';
import { canFlash } from './flashvsr.js';
import { EXTRA_NODES, PART_CLASS, STUDIO_NODES } from './joins.js';
import type { Mapping } from './mapping.js';
import type { ObjectInfo } from './h3.js';
import { canSparse, mtVae, speedLora } from './speed.js';
import { upscaleParts } from './upscale.js';

export type WorkflowCheck = {
  workflow_id: string;
  name: string;
  missing_nodes: string[];
  missing_models: string[];
  /** Has the nodes that save take data and join shots; unset in checks made before those. */
  studio_nodes?: boolean;
  /** Has the ones added since, for joining finished videos and holding a look. */
  studio_extras?: boolean;
  /** Has the one that makes part of a take again. */
  studio_redo?: boolean;
  /** Has ComfyUI's faster attention. */
  sparse_attention?: boolean;
  /** Its H3 video VAE with the retrained decoder, if it has one. */
  mt_vae?: string | null;
  /** The speed LoRA for drafts that fits its model, if it has one. */
  speed_lora?: string | null;
  /** Its H3 upscale model, if it has one. */
  upscaler?: string | null;
  /** What it lacks to upscale takes; null when it has everything. */
  upscale_lacks?: 'comfyui' | 'studio_nodes' | 'model' | null;
  /** Has the FlashVSR nodes; unset in checks made before those. */
  flashvsr?: boolean;
};

/**
 * Compares a workflow with what a pod has: node classes it lacks, and model or file choices
 * (combo inputs) whose value the pod doesn't list. Inputs the studio fills are skipped.
 */
export function checkWorkflowOnPod(
  info: ObjectInfo,
  w: { id: string; name: string; graph: ComfyGraph; mapping: Mapping },
): WorkflowCheck {
  const filled = new Set(
    [...w.mapping.pictures, ...w.mapping.audios].map((p) => `${p.node_id}.${p.input}`),
  );
  const missing_nodes = new Set<string>();
  const missing_models = new Set<string>();
  for (const [id, n] of Object.entries(w.graph)) {
    const def = info[n.class_type];
    if (!def) {
      missing_nodes.add(n.class_type);
      continue;
    }
    for (const [k, v] of Object.entries(n.inputs)) {
      if (isLink(v) || typeof v !== 'string' || filled.has(`${id}.${k}`)) continue;
      const spec = def.input?.required?.[k] ?? def.input?.optional?.[k];
      const options = Array.isArray(spec) ? spec[0] : undefined;
      if (
        Array.isArray(options) &&
        options.length > 0 &&
        options.every((o) => typeof o === 'string') &&
        !options.includes(v)
      ) {
        missing_models.add(v);
      }
    }
  }
  return {
    workflow_id: w.id,
    name: w.name,
    missing_nodes: [...missing_nodes].sort(),
    missing_models: [...missing_models].sort(),
    studio_nodes: STUDIO_NODES.every((c) => !!info[c]),
    studio_extras: EXTRA_NODES.every((c) => !!info[c]),
    studio_redo: !!info[PART_CLASS],
    sparse_attention: canSparse(info),
    mt_vae: mtVae(info),
    speed_lora: speedLora(info, w.graph),
    ...upscaleParts(info),
    flashvsr: canFlash(info),
  };
}
