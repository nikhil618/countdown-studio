import type { JobDetails, JobSentFile } from '@studio/shared';
import { nodeTitle, type ComfyGraph } from '../comfy/graph.js';
import { wireTakes } from '../comfy/joins.js';
import { applyMapping, needsBlank, placements, runInputsFor } from '../comfy/mapping.js';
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
export function jobDetails(db: Db, id: string): JobDetails {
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
  const { after, before } = r.inputs.joins ?? {};
  const held = {
    ...(after && { start: { name: podName(after.file), drop: after.drop, sound: after.sound } }),
    ...(before && { end: { name: podName(before.file), skip: before.skip } }),
  };
  const graph: ComfyGraph =
    (r.sentGraph as ComfyGraph | null) ??
    wireTakes(applyMapping(w.graph, w.mapping, values), {
      save: r.kind === 'shot_video',
      held,
    });
  return {
    job: getJob(db, id),
    comfy_prompt_id: r.comfyPromptId ?? null,
    pictures: sent(r.inputs.pictures, pictures, w.mapping.pictures),
    audios: sent(r.inputs.audios, audios, w.mapping.audios),
    takes: [
      ...(held.start ? [{ end: 'start' as const, pod_filename: held.start.name }] : []),
      ...(held.end ? [{ end: 'end' as const, pod_filename: held.end.name }] : []),
    ],
    music: r.inputs.music
      ? {
          name: r.inputs.music.name,
          lyrics: r.inputs.music.lyrics,
          duration_s: r.inputs.music.duration_s,
        }
      : null,
    only: r.inputs.only ?? null,
    placements: placements(w.mapping, values).map((p) => ({ ...p, node_title: title(p.node_id) })),
    graph,
    graph_source: r.sentGraph ? 'sent' : 'rebuilt',
  };
}
