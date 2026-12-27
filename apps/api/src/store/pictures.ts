import type { BuildPicture } from '@studio/shared';
import type { jobs } from '../db/schema.js';
import { fileUrl } from './library.js';

type JobRow = typeof jobs.$inferSelect;

/** The picture a job made: its named output when asked for, else its first picture. */
export function pickOutput(j: JobRow, output?: string) {
  if (output) return j.outputs.find((o) => o.name === output);
  return j.outputs.find((o) => o.mime.startsWith('image/')) ?? j.outputs[0];
}

/** A drawn panel, as the picture a later panel is drawn from. */
export const panelFile = (out: { sha256: string; mime: string }, number: number) => ({
  sha256: out.sha256,
  filename: `Panel ${number}`,
  mime: out.mime,
});

/** A picture job as shown while it waits, is made, or is done. */
export function jobPicture(
  rows: Map<string, JobRow>,
  id: string,
  output?: string,
  reasons: Map<string, string> = new Map(),
): BuildPicture {
  const j = rows.get(id);
  if (!j)
    return {
      job_id: id,
      status: 'failed',
      url: null,
      error: 'The job is gone.',
      waiting_for: null,
    };
  const out = pickOutput(j, output);
  const status: BuildPicture['status'] =
    j.status === 'held'
      ? 'held'
      : j.status === 'succeeded' && out
        ? 'ready'
        : j.status === 'failed' || j.status === 'canceled' || j.status === 'succeeded'
          ? 'failed'
          : j.status === 'staged' || j.status === 'queued'
            ? 'waiting'
            : 'making';
  return {
    job_id: j.id,
    status,
    url: status === 'ready' ? fileUrl(out!.sha256) : null,
    error: status === 'failed' ? (j.error ?? 'No picture came back.') : null,
    waiting_for:
      status === 'held'
        ? 'Made once you approve a look.'
        : status === 'waiting'
          ? (reasons.get(j.id) ?? j.error ?? 'Waiting for a pod.')
          : null,
  };
}
