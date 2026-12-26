import type { ComfyGraph } from './graph.js';
import { isLink } from './graph.js';
import { h3Sampler } from './joins.js';

/** ComfyUI's own node (0.48 and later) that skips the attention a clip barely needs. */
const SPARSE_CLASS = 'BlockSparseAttention';
const SPARSE_ID = 'studio_sparse';
/** The H3 video VAE with a retrained decoder. It reads and writes the same take data. */
const MT_VAE = /(^|[\\/])minimax_h3_(mt_video_vae|video_vae_mt)[^\\/]*\.safetensors$/i;
const VIDEO_VAE = /(^|[\\/])minimax_h3_(mt_)?video_vae[^\\/]*\.safetensors$/i;

type Inputs = Record<string, unknown[]>;
type NodeInfo = { input?: { required?: Inputs; optional?: Inputs } } | undefined;

/** Does this pod's node offer the method H3 can use without weights trained for it? */
export const canSparse = (info: Record<string, NodeInfo>) =>
  JSON.stringify(info[SPARSE_CLASS]?.input?.required?.selection ?? '').includes('"spark-attn"');

/** The retrained VAE's name on this pod, the smaller int8 file first, or null. */
export function mtVae(info: Record<string, NodeInfo>): string | null {
  const spec = info.VAELoader?.input?.required?.vae_name;
  // Newer ComfyUI gives a type and its options, older ones the list itself.
  const list = Array.isArray(spec?.[0])
    ? spec[0]
    : (spec?.[1] as { options?: unknown[] } | undefined)?.options;
  const found = (list ?? []).filter((v): v is string => typeof v === 'string' && MT_VAE.test(v));
  return found.find((v) => /int8/i.test(v)) ?? found[0] ?? null;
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
  // The model goes to the sampler itself, or to the guider it is run by.
  const { model, guider } = g[id]!.inputs;
  const from = model ?? (isLink(guider) ? g[guider[0]]?.inputs.model : undefined);
  if (!isLink(from)) return g;
  // Last in the chain: the sampler and the scheduler both get it.
  for (const n of Object.values(g)) {
    const m = n.inputs.model;
    if (isLink(m) && m[0] === from[0] && m[1] === from[1]) n.inputs.model = [SPARSE_ID, 0];
  }
  g[SPARSE_ID] = {
    class_type: SPARSE_CLASS,
    inputs: {
      model: from,
      selection: 'spark-attn',
      'selection.keep_percent': 20,
      start_percent: 0,
      end_percent: 1,
      dense_blocks: '',
      min_tokens: 12288,
      extra_tokens: 256,
      sink_conditioning: 'exact_kv_and_rows',
      verbose: false,
    },
    _meta: { title: 'Faster attention' },
  };
  return g;
}
