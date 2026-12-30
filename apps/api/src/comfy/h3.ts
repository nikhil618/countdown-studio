import { isLink, type ComfyGraph } from './graph.js';
import { h3Sampler } from './joins.js';

type Inputs = Record<string, unknown[]>;
/** A pod's nodes, as ComfyUI's /object_info lists them. */
export type ObjectInfo = Record<
  string,
  { input?: { required?: Inputs; optional?: Inputs } } | undefined
>;

/** The files or options a node's input offers on this pod. */
export function choices(info: ObjectInfo, node: string, input: string): string[] {
  const spec = info[node]?.input?.required?.[input];
  // Newer ComfyUI gives a type and its options, older ones the list itself.
  const list = Array.isArray(spec?.[0])
    ? spec[0]
    : (spec?.[1] as { options?: unknown[] } | undefined)?.options;
  return (list ?? []).filter((v): v is string => typeof v === 'string');
}

/** What the H3 sampler runs: its own model input, or the one of the guider it is run by. */
export function modelLink(graph: ComfyGraph) {
  const id = h3Sampler(graph);
  if (!id) return undefined;
  const { model, guider } = graph[id]!.inputs;
  const from = model ?? (isLink(guider) ? graph[guider[0]]?.inputs.model : undefined);
  return isLink(from) ? from : undefined;
}

/** A copy of an H3 graph with a node last in the model's chain, before the sampler and scheduler. */
export function putInModel(
  graph: ComfyGraph,
  id: string,
  title: string,
  class_type: string,
  inputs: Record<string, unknown>,
): ComfyGraph {
  const from = modelLink(graph);
  if (!from) return graph;
  const g = structuredClone(graph);
  for (const n of Object.values(g)) {
    const m = n.inputs.model;
    if (isLink(m) && m[0] === from[0] && m[1] === from[1]) n.inputs.model = [id, 0];
  }
  g[id] = { class_type, inputs: { model: from, ...inputs }, _meta: { title } };
  return g;
}

/**
 * Where an H3 graph keeps its schedule: the node with the number of steps, and the one that names
 * the sampling method. Both are the sampler itself in a KSampler.
 */
export function sampling(graph: ComfyGraph) {
  const id = h3Sampler(graph);
  if (!id) return undefined;
  const sampler = graph[id]!;
  const { sigmas, sampler: method } = sampler.inputs;
  let at = isLink(sigmas) ? graph[sigmas[0]] : sampler;
  // Nodes between the scheduler and the sampler only change its steps.
  for (let i = 0; at && typeof at.inputs.steps !== 'number' && i < 10; i++) {
    const up = at.inputs.sigmas;
    at = isLink(up) ? graph[up[0]] : undefined;
  }
  const named = isLink(method) ? graph[method[0]] : sampler;
  return {
    id,
    sampler,
    steps: at,
    method: typeof named?.inputs.sampler_name === 'string' ? named : undefined,
  };
}
