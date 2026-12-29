import { WorkflowMapping, isShotPurpose, type WorkflowKind } from '@studio/shared';
import { type ComfyGraph, type Analysis, isLink } from './graph.js';

/** Where each studio input goes in a workflow. Every list may target several nodes. */
export const Mapping = WorkflowMapping;
export type Mapping = WorkflowMapping;

/** A first guess at the mapping from the node names, for the person to adjust. */
export function suggestMapping(a: Analysis): Mapping {
  const ports = (pred: (input: string, n: Analysis['nodes'][number]) => boolean) =>
    a.nodes.flatMap((n) =>
      Object.keys(n.literals)
        .filter((k) => pred(k, n))
        .map((input) => ({ node_id: n.id, input })),
    );
  const PROMPT_INPUTS = ['text', 'prompt', 'tags'];
  const promptInput = (n: Analysis['nodes'][number]) =>
    PROMPT_INPUTS.find((k) => typeof n.literals[k] === 'string');
  const textNodes = a.nodes.filter((n) => promptInput(n));
  const positive = textNodes.find((n) => !/neg/i.test(n.title)) ?? textNodes[0];
  return Mapping.parse({
    prompt: positive ? [{ node_id: positive.id, input: promptInput(positive)! }] : [],
    size: a.nodes
      .filter((n) => typeof n.literals.width === 'number' && typeof n.literals.height === 'number')
      .slice(0, 1)
      .map((n) => ({ node_id: n.id })),
    frames: ports(
      (k, n) =>
        /^(length|frames|num_frames|frame_count|video_length)$/.test(k) &&
        typeof n.literals[k] === 'number',
    ).slice(0, 1),
    duration: ports(
      (k, n) =>
        (k === 'seconds' || (k === 'duration' && /audio/i.test(n.class_type))) &&
        typeof n.literals[k] === 'number',
    ),
    lyrics: ports((k, n) => k === 'lyrics' && typeof n.literals[k] === 'string'),
    seed: ports((k, n) => /^(seed|noise_seed)$/.test(k) && typeof n.literals[k] === 'number'),
    pictures: a.image_loaders.map((l) => ({
      node_id: l.node_id,
      input: 'image',
      when_empty: 'remove' as const,
    })),
    audios: a.audio_loaders.map((l) => ({ node_id: l.node_id, input: 'audio' })),
    batch: ports((k) => k === 'batch_size').slice(0, 1),
    output_node_id:
      a.outputs.find((o) => !/preview/i.test(o.title))?.node_id ?? a.outputs[0]?.node_id ?? null,
  });
}

/** Problems that stop a mapping from being used. */
const MADE: Record<WorkflowKind, string> = { video: 'clip', image: 'picture', audio: 'track' };

export function checkMapping(m: Mapping, graph: ComfyGraph, kind: WorkflowKind): string[] {
  const errs: string[] = [];
  const has = (p: { node_id: string }, input?: string) => {
    const n = graph[p.node_id];
    if (!n) return (errs.push(`Node ${p.node_id} is not in the workflow`), false);
    if (input && !(input in n.inputs))
      return (errs.push(`Node ${p.node_id} has no input “${input}”`), false);
    return true;
  };
  m.prompt.forEach((p) => has(p, p.input));
  m.size.forEach((p) => has(p, p.width_input) && has(p, p.height_input));
  [
    ...m.frames,
    ...m.duration,
    ...m.lyrics,
    ...m.seed,
    ...m.batch,
    ...m.pictures,
    ...m.audios,
  ].forEach((p) => has(p, p.input));
  if (m.prompt.length === 0) errs.push('Choose where the prompt goes');
  if (m.outputs.length) {
    m.outputs.forEach((o) => has(o));
    const names = m.outputs.map((o) => o.name);
    const twice = names.filter((n, i) => names.indexOf(n) !== i);
    if (twice.length) errs.push(`Output names must differ (${[...new Set(twice)].join(', ')})`);
  } else if (!m.output_node_id) errs.push(`Choose the node that saves the finished ${MADE[kind]}`);
  else has({ node_id: m.output_node_id });
  if (kind === 'video' && m.frames.length === 0) errs.push('Choose where the frame count goes');
  if (kind === 'audio' && m.duration.length === 0) errs.push('Choose where the length goes');
  return errs;
}

export function frameCount(m: Mapping, durationS: number): number {
  return Math.round((durationS * m.fps) / m.frame_multiple) * m.frame_multiple + m.frame_offset;
}

export type RunInputs = {
  prompt: string;
  width: number;
  height: number;
  frames?: number;
  /** Audio workflows: length in seconds. */
  duration_s?: number;
  /** Music workflows: lyrics (empty for an instrumental). */
  lyrics?: string;
  seed: number;
  /** File names already uploaded to the pod, in slot order. */
  pictures: string[];
  audios: string[];
  batch?: number;
  /**
   * Named outputs to make; the others' save nodes are left out, so ComfyUI skips the passes
   * that only feed them. Unset: every output.
   */
  only?: string[];
  /** Pod file name of the 1×1 placeholder, for picture slots set to `blank`. */
  blank?: string;
};

/** Returns a copy of the graph with the studio's values written into the mapped inputs. */
export function applyMapping(graph: ComfyGraph, m: Mapping, v: RunInputs): ComfyGraph {
  const g: ComfyGraph = structuredClone(graph);
  const set = (p: { node_id: string; input: string }, value: unknown) => {
    const n = g[p.node_id];
    if (n) n.inputs[p.input] = value;
  };
  m.prompt.forEach((p) => set(p, v.prompt));
  m.size.forEach((p) => {
    set({ node_id: p.node_id, input: p.width_input }, v.width);
    set({ node_id: p.node_id, input: p.height_input }, v.height);
  });
  if (v.frames !== undefined) m.frames.forEach((p) => set(p, v.frames));
  if (v.duration_s !== undefined) m.duration.forEach((p) => set(p, v.duration_s));
  if (v.lyrics !== undefined) m.lyrics.forEach((p) => set(p, v.lyrics));
  m.seed.forEach((p) => set(p, v.seed));
  if (v.batch !== undefined) m.batch.forEach((p) => set(p, v.batch));
  const fill = (
    slots: { node_id: string; input: string; when_empty?: 'remove' | 'blank' }[],
    files: string[],
  ) => {
    slots.forEach((p, i) => {
      if (files[i] !== undefined) set(p, files[i]);
      else if (p.when_empty === 'blank' && v.blank) set(p, v.blank);
      else removeNode(g, p.node_id);
    });
  };
  fill(m.pictures, v.pictures);
  fill(m.audios, v.audios);
  if (v.only) for (const o of m.outputs) if (!v.only.includes(o.name)) removeNode(g, o.node_id);
  return g;
}

/** The named outputs a job collects: all of them, or only the ones it asked for. */
export const outputsFor = (m: Mapping, only?: string[]) =>
  only ? m.outputs.filter((o) => only.includes(o.name)) : m.outputs;

/** Removes a node and every input that links to it (an unused, "switched off" slot). */
function removeNode(g: ComfyGraph, id: string) {
  delete g[id];
  for (const n of Object.values(g)) {
    for (const [k, val] of Object.entries(n.inputs))
      if (isLink(val) && val[0] === id) delete n.inputs[k];
  }
}

/** Does a job with this many pictures need the 1×1 placeholder on the pod? */
export const needsBlank = (m: Mapping, pictures: number) =>
  m.pictures.some((p, i) => i >= pictures && p.when_empty === 'blank');

/** What a saved job holds that goes into its workflow. */
export type JobValues = {
  prompt: string;
  width: number;
  height: number;
  frames: number | null;
  seed: number;
  inputs: { music?: { lyrics: string; duration_s: number }; only?: string[] };
};

/** The values a job writes into its workflow, given the files' names on the pod. */
export function runInputsFor(
  j: JobValues,
  purpose: string,
  files: { pictures: string[]; audios: string[]; blank?: string },
): RunInputs {
  return {
    prompt: j.prompt,
    width: j.width,
    height: j.height,
    frames: j.frames ?? undefined,
    ...(j.inputs.music && {
      duration_s: j.inputs.music.duration_s,
      lyrics: j.inputs.music.lyrics,
    }),
    seed: j.seed,
    pictures: files.pictures,
    audios: files.audios,
    blank: files.blank,
    batch: isShotPurpose(purpose) ? undefined : 1,
    ...(j.inputs.only && { only: j.inputs.only }),
  };
}

export type Placement = {
  what: string;
  node_id: string;
  input: string;
  value: unknown;
  empty: 'removed' | 'blank' | null;
};

/** Where applyMapping writes each value, in the same order, for people checking a job. */
export function placements(m: Mapping, v: RunInputs): Placement[] {
  const out: Placement[] = [];
  const put = (what: string, p: { node_id: string; input: string }, value: unknown) =>
    out.push({ what, node_id: p.node_id, input: p.input, value, empty: null });
  m.prompt.forEach((p) => put('Prompt', p, v.prompt));
  m.size.forEach((p) => {
    put('Width', { node_id: p.node_id, input: p.width_input }, v.width);
    put('Height', { node_id: p.node_id, input: p.height_input }, v.height);
  });
  if (v.frames !== undefined) m.frames.forEach((p) => put('Frames', p, v.frames));
  if (v.duration_s !== undefined) m.duration.forEach((p) => put('Length (s)', p, v.duration_s));
  if (v.lyrics !== undefined) m.lyrics.forEach((p) => put('Lyrics', p, v.lyrics));
  m.seed.forEach((p) => put('Seed', p, v.seed));
  if (v.batch !== undefined) m.batch.forEach((p) => put('Batch size', p, v.batch));
  const fill = (
    word: string,
    slots: { node_id: string; input: string; when_empty?: 'remove' | 'blank' }[],
    files: string[],
  ) =>
    slots.forEach((p, i) => {
      const what = `${word} ${i + 1}`;
      if (files[i] !== undefined) put(what, p, files[i]);
      else if (p.when_empty === 'blank' && v.blank)
        out.push({ what, node_id: p.node_id, input: p.input, value: v.blank, empty: 'blank' });
      else out.push({ what, node_id: p.node_id, input: p.input, value: null, empty: 'removed' });
    });
  fill('Picture', m.pictures, v.pictures);
  fill('Audio', m.audios, v.audios);
  return out;
}
