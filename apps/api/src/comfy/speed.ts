import type { ComfyGraph } from './graph.js';
import { choices, modelLink, putInModel, sampling, type ObjectInfo } from './h3.js';
import { h3Sampler } from './joins.js';

/** ComfyUI's own node (0.48 and later) that skips the attention a clip barely needs. */
const SPARSE_CLASS = 'BlockSparseAttention';
const SPARSE_ID = 'studio_sparse';
/** The H3 video VAE with a retrained decoder. It reads and writes the same take data. */
const MT_VAE = /(^|[\\/])minimax_h3_(mt_video_vae|video_vae_mt)[^\\/]*\.safetensors$/i;
const VIDEO_VAE = /(^|[\\/])minimax_h3_(mt_)?video_vae[^\\/]*\.safetensors$/i;

/** LightX2V's 8-step Ref2V LoRA, which has Larryvrh's Turbo v4 and Pika's Flex in it. */
const SPEED_LORA = /minimax_h3_ref2v_turbo_fusion_8step[^\\/]*_comfyui\.safetensors$/i;
/** Any LoRA or model made for few steps. A second one on top of it breaks the picture. */
const FEW_STEPS = /turbo|pdmd|hyperflow|distill|\d+[-_]?(step|nfe)/i;
const DRAFT_ID = 'studio_draft';
export const DRAFT_STEPS = 8;

/** Does this pod's node offer the method H3 can use without weights trained for it? */
export const canSparse = (info: ObjectInfo) =>
  JSON.stringify(info[SPARSE_CLASS]?.input?.required?.selection ?? '').includes('"spark-attn"');

/** The retrained VAE's name on this pod, the smaller int8 file first, or null. */
export function mtVae(info: ObjectInfo): string | null {
  const found = choices(info, 'VAELoader', 'vae_name').filter((v) => MT_VAE.test(v));
  return found.find((v) => /int8/i.test(v)) ?? found[0] ?? null;
}

const files = (graph: ComfyGraph, input: RegExp) =>
  Object.values(graph).flatMap((n) =>
    Object.entries(n.inputs).flatMap(([k, v]) =>
      input.test(k) && typeof v === 'string' ? [v] : [],
    ),
  );

/** Does the workflow render in few steps by itself? */
export const isFewSteps = (graph: ComfyGraph) =>
  files(graph, /^(unet|lora|ckpt)_name/).some((f) => FEW_STEPS.test(f));

/** Can this workflow render a draft: an H3 one with a model and steps the studio can find? */
export const canDraft = (graph: ComfyGraph) =>
  !isFewSteps(graph) && !!modelLink(graph) && !!sampling(graph)?.steps;

/**
 * The speed LoRA on this pod for the workflow's model, or null. Pruned models have their own; when
 * the names don't settle it, the one that is there is used.
 */
export function speedLora(info: ObjectInfo, graph: ComfyGraph): string | null {
  const pruned = files(graph, /^unet_name$/).some((f) => /pruned/i.test(f));
  // The full one before the smaller r32 copy of it.
  const off = (f: string) => (/pruned/i.test(f) === pruned ? 0 : 2) + (/lite/i.test(f) ? 1 : 0);
  const found = choices(info, 'LoraLoaderModelOnly', 'lora_name').filter((f) => SPEED_LORA.test(f));
  return found.sort((a, b) => off(a) - off(b))[0] ?? null;
}

/** A copy of an H3 graph that renders in 8 steps with the speed LoRA, at the LoRA's settings. */
export function wireDraft(graph: ComfyGraph, lora: string | undefined): ComfyGraph {
  if (!lora || !canDraft(graph)) return graph;
  const g = putInModel(graph, DRAFT_ID, 'Speed LoRA for drafts', 'LoraLoaderModelOnly', {
    lora_name: lora,
    strength_model: 1,
  });
  const s = sampling(g)!;
  s.steps!.inputs.steps = DRAFT_STEPS;
  if ('scheduler' in s.steps!.inputs) s.steps!.inputs.scheduler = 'simple';
  if ('denoise' in s.steps!.inputs) s.steps!.inputs.denoise = 1;
  if (s.method) s.method.inputs.sampler_name = 'euler';
  for (const n of Object.values(g))
    if (n.class_type === 'MiniMaxH3SigmaShift')
      Object.assign(n.inputs, { shift_video: 12, shift_audio: 3 });
  return g;
}

/** Was this graph rendered with less attention? */
export const isFast = (graph: unknown) => !!graph && SPARSE_ID in (graph as ComfyGraph);

/** Did this graph draw its picture with the retrained VAE? */
export const usesMtVae = (graph: unknown) =>
  Object.values((graph ?? {}) as ComfyGraph).some(
    (n) => typeof n.inputs.vae_name === 'string' && MT_VAE.test(n.inputs.vae_name),
  );

/** A copy of an H3 graph with the faster attention, the retrained VAE, or both. */
export function wireSpeed(
  graph: ComfyGraph,
  o: { sparse?: boolean; vae?: string | null },
): ComfyGraph {
  const id = h3Sampler(graph);
  if (!id || (!o.sparse && !o.vae)) return graph;
  const g = structuredClone(graph);
  if (o.vae)
    for (const n of Object.values(g))
      if (typeof n.inputs.vae_name === 'string' && VIDEO_VAE.test(n.inputs.vae_name))
        n.inputs.vae_name = o.vae;
  const has = Object.values(g).some((n) => n.class_type === SPARSE_CLASS);
  if (!o.sparse || has) return g;
  return putInModel(g, SPARSE_ID, 'Faster attention', SPARSE_CLASS, {
    selection: 'spark-attn',
    'selection.keep_percent': 20,
    start_percent: 0,
    end_percent: 1,
    dense_blocks: '',
    min_tokens: 12288,
    extra_tokens: 256,
    sink_conditioning: 'exact_kv_and_rows',
    verbose: false,
  });
}
