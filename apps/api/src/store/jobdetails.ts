import type { JobDetails, JobSentFile } from '@studio/shared';
import { nodeTitle, type ComfyGraph } from '../comfy/graph.js';
import { namedTakes } from '../comfy/joins.js';
import { needsBlank, placements, runInputsFor } from '../comfy/mapping.js';
import { flashGraph } from '../comfy/flashvsr.js';
import { shotGraph } from '../comfy/shotgraph.js';
import { namedUpscale } from '../comfy/upscale.js';
import type { Db } from '../db/index.js';
import { BLANK_SHA } from '../render/dispatcher.js';
import { getJob, jobRow, ext } from './jobs.js';
import { fileUrl } from './library.js';
import { cachedPodFile } from './pods.js';
import { loadWorkflow } from './workflows.js';

type File = { sha256: string; filename: string; mime: string };

/**
 * Everything a job sends to its pod: the prompt, the files in slot order, where each value goes in
 * the workflow, and the workflow itself. Jobs sent since the studio began keeping it show the exact
 * workflow; older or unsent ones show it made again from the job's saved values.
 */
export async function jobDetails(db: Db, id: string): Promise<JobDetails> {
  const r = jobRow(db, id);
  const w = loadWorkflow(db, r.workflowId);
  // The name a file has, or will have, on the pod: what the dispatcher uploads it as.
  const podName = (f: File) =>
    (r.podId && cachedPodFile(db, r.podId, f.sha256)) || `${f.sha256.slice(0, 16)}${ext(f)}`;
  const pictures = r.inputs.pictures.map(podName);
  const audios = r.inputs.audios.map(podName);
  const blank = needsBlank(w.mapping, pictures.length)
    ? podName({ sha256: BLANK_SHA, filename: 'studio_blank_1x1.png', mime: 'image/png' })
    : undefined;
  const values = runInputsFor(r, w.purpose, { pictures, audios, blank });
  const title = (nodeId: string) => {
    const n = w.graph[nodeId];
    return n ? nodeTitle(nodeId, n) : `Node ${nodeId}`;
  };
  const sent = (files: File[], names: string[], slots: { node_id: string }[]): JobSentFile[] =>
    files.map((f, i) => ({
      slot: i + 1,
      sha256: f.sha256,
      filename: f.filename,
      mime: f.mime,
      url: fileUrl(f.sha256),
      pod_filename: names[i] ?? null,
      node_title: slots[i] ? title(slots[i].node_id) : null,
    }));
  const { file: video, flash } = r.inputs.upscale ?? {};
  const held = await namedTakes(r.inputs, podName);
  const guide = r.inputs.guide && podName(r.inputs.guide);
  const graph: ComfyGraph =
    (r.sentGraph as ComfyGraph | null) ??
    (flash && flashGraph({ ...flash, video: podName(video!), seed: r.seed })) ??
    shotGraph(w, values, {
      ...{ guide, held, sparse: r.inputs.fast },
      lora: r.inputs.draft ? 'the pod’s speed LoRA' : undefined,
      save: r.kind === 'shot_video' || r.kind === 'upscale',
      upscale: await namedUpscale(r, 'the pod’s upscale model', podName),
    });
  return {
    job: getJob(db, id),
    comfy_prompt_id: r.comfyPromptId ?? null,
    pictures: sent(r.inputs.pictures, pictures, w.mapping.pictures),
    audios: sent(r.inputs.audios, audios, w.mapping.audios),
    guide: r.inputs.guide
      ? { ...sent([r.inputs.guide], [guide!], [])[0]!, node_title: 'the H3 node, as a video' }
      : null,
    takes: [
      ...(['start', 'end', 'look', 'part'] as const).flatMap((end) =>
        held[end] ? [{ end, pod_filename: held[end].name }] : [],
      ),
    ],
    music: r.inputs.music
      ? {
          name: r.inputs.music.name,
          lyrics: r.inputs.music.lyrics,
          duration_s: r.inputs.music.duration_s,
        }
      : null,
    only: r.inputs.only ?? null,
    placements: flash
      ? []
      : placements(w.mapping, values).map((p) => ({ ...p, node_title: title(p.node_id) })),
    graph,
    graph_source: r.sentGraph ? 'sent' : 'rebuilt',
  };
}
