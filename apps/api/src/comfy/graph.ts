/**
 * ComfyUI API-format workflows ("Export (API)"): `{ "<node id>": { class_type, inputs, _meta } }`.
 * An input is a literal value or a link `[sourceNodeId, outputIndex]`.
 */
export type ComfyNode = {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
};
export type ComfyGraph = Record<string, ComfyNode>;

export const isLink = (v: unknown): v is [string, number] =>
  Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'number';

/** Throws unless `value` looks like an API-format workflow (not the UI-format save file). */
export function asGraph(value: unknown): ComfyGraph {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Not a workflow');
  const v = value as Record<string, unknown>;
  if ('nodes' in v && 'links' in v) {
    throw new Error('This is a ComfyUI save file. Export it with “Export (API)” instead.');
  }
  const entries = Object.entries(v);
  if (entries.length === 0) throw new Error('The workflow has no nodes');
  for (const [id, n] of entries) {
    const node = n as Partial<ComfyNode>;
    if (
      !node ||
      typeof node.class_type !== 'string' ||
      typeof node.inputs !== 'object' ||
      node.inputs === null
    ) {
      throw new Error(`Node ${id} is not an API-format node`);
    }
  }
  return v as ComfyGraph;
}

export const nodeTitle = (id: string, n: ComfyNode) =>
  n._meta?.title?.trim() || `${n.class_type} ${id}`;

/** The word a workflow puts before every prompt for its LoRA: the text of a "trigger word" node. */
export function triggerWord(graph: ComfyGraph): string | null {
  for (const n of Object.values(graph)) {
    const text = n.inputs.string_a;
    if (/trigger word/i.test(n._meta?.title ?? '') && typeof text === 'string')
      return text.trim().replace(/[.,]+$/, '') || null;
  }
  return null;
}

const OUTPUT_CLASSES =
  /^(SaveImage|PreviewImage|SaveVideo|SaveAnimatedWEBP|SaveAnimatedPNG|VHS_VideoCombine|SaveWEBM|SaveAudio|.*Save.*)$/;
const IMAGE_LOADERS = /^(LoadImage|LoadImageMask|ETN_LoadImageBase64)$/;
const AUDIO_LOADERS = /^(LoadAudio|VHS_LoadAudio|VHS_LoadAudioUpload)$/;

export type Port = { node_id: string; input: string };

export type Analysis = {
  nodes: { id: string; title: string; class_type: string; literals: Record<string, unknown> }[];
  class_types: string[];
  outputs: { node_id: string; title: string }[];
  image_loaders: { node_id: string; title: string }[];
  audio_loaders: { node_id: string; title: string }[];
};

/** Lists what a mapping can target: literal inputs, loaders and output nodes. */
export function analyse(graph: ComfyGraph): Analysis {
  const ids = Object.keys(graph).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  const nodes = ids.map((id) => {
    const n = graph[id]!;
    const literals = Object.fromEntries(Object.entries(n.inputs).filter(([, v]) => !isLink(v)));
    return { id, title: nodeTitle(id, n), class_type: n.class_type, literals };
  });
  const pick = (re: RegExp) =>
    nodes.filter((n) => re.test(n.class_type)).map((n) => ({ node_id: n.id, title: n.title }));
  return {
    nodes,
    class_types: [...new Set(nodes.map((n) => n.class_type))].sort(),
    outputs: pick(OUTPUT_CLASSES),
    image_loaders: pick(IMAGE_LOADERS),
    audio_loaders: pick(AUDIO_LOADERS),
  };
}

const MODEL_FILE = /\.(safetensors|sft|ckpt|pt|pth|gguf|bin|onnx)$/i;

/** The model files a graph loads (any literal input naming one), sorted. */
export function modelFiles(graph: ComfyGraph): string[] {
  const files = new Set<string>();
  for (const n of Object.values(graph))
    for (const v of Object.values(n.inputs))
      if (typeof v === 'string' && MODEL_FILE.test(v)) files.add(v);
  return [...files].sort();
}
