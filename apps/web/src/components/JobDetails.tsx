import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { JobDetails as Details, JobPlacement } from '@studio/shared';
import { api } from '../api';
import { ErrorText, Working } from './ui';
import { Pic } from './Pic';

const pre =
  'm-0 max-h-[320px] overflow-auto rounded-md bg-[#232532] px-3 py-2.5 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap text-[#cfd3e5] [overflow-wrap:anywhere]';
const heading = 'text-[12px] font-medium text-muted';
const small =
  'min-h-9 rounded-md border border-accent-strong px-2.5 text-[13px] text-ink disabled:opacity-50';

const n = (x: number) => x.toLocaleString('en-US');
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

/** A value as it sits in the workflow, short enough for one table cell. */
function shown(p: JobPlacement, prompt: string) {
  if (p.empty === 'removed') return 'Nothing to put here, so this node was taken out';
  if (p.empty === 'blank') return `${String(p.value)} (blank picture)`;
  if (p.what === 'Prompt' && p.value === prompt) return 'The prompt above';
  const s = typeof p.value === 'string' ? p.value : JSON.stringify(p.value);
  return s.length > 140 ? `${s.slice(0, 140)}…` : s;
}

function download(d: Details) {
  const blob = new Blob([JSON.stringify(d.graph, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${d.job.label.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'job'}_${d.job.id}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Everything one job sends to its pod, to check a prompt or a render against it. */
export function JobDetailsPanel({ jobId }: { jobId: string }) {
  const q = useQuery({
    queryKey: ['job-details', jobId],
    queryFn: () => api.jobDetails(jobId),
    // A job still on its way shows the exact workflow once it reaches a pod.
    refetchInterval: (x) =>
      x.state.data && ['queued', 'held', 'uploading'].includes(x.state.data.job.status)
        ? 3000
        : false,
  });
  const [copied, setCopied] = useState<'prompt' | 'workflow' | null>(null);
  const copy = (what: 'prompt' | 'workflow', text: string) => {
    void navigator.clipboard?.writeText(text).then(() => setCopied(what));
  };
  if (q.isPending) return <Working />;
  if (q.isError) return <ErrorText error={q.error} />;
  const d = q.data;
  const j = d.job;
  const facts: [string, string | null][] = [
    ['Workflow', `${j.workflow_name} v${j.workflow_version}`],
    ['Seed', String(j.seed)],
    ['Size', `${j.width} × ${j.height}`],
    ['Frames', j.frames !== null ? String(j.frames) : null],
    ...d.takes.map((t): [string, string] => [
      {
        start: 'Carries on from take',
        end: 'Ends on take',
        look: 'Look held to take',
        part: 'Makes part again of take',
      }[t.end],
      t.pod_filename,
    ]),
    ['Frames made again', j.part ? `${j.part.first} to ${j.part.last}, counted from 0` : null],
    ['Faster attention', j.fast ? 'Yes' : null],
    ['Take data', j.has_data ? 'Saved' : null],
    ['Pod', j.pod_name],
    ['ComfyUI prompt id', d.comfy_prompt_id],
    ['Only these outputs', d.only?.join(', ') ?? null],
    ['Queued', when(j.created_at)],
    ['Sent', when(j.started_at)],
    ['Back', when(j.finished_at)],
    ['Job id', j.id],
  ];
  const files = [
    ...d.pictures.map((f) => ({ ...f, word: 'Picture' })),
    ...d.audios.map((f) => ({ ...f, word: 'Audio' })),
    ...(d.guide ? [{ ...d.guide, word: 'Blockout' }] : []),
  ];
  return (
    <section
      aria-label={`Details of ${j.label}`}
      className="flex flex-col gap-3 rounded-lg border border-dashed border-[#595d6c] bg-[#1b1d2c] p-3.5"
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={heading}>Prompt ({n(j.prompt.length)} characters)</span>
          <button type="button" className={small} onClick={() => copy('prompt', j.prompt)}>
            {copied === 'prompt' ? 'Copied' : 'Copy prompt'}
          </button>
        </div>
        <pre className={pre}>{j.prompt || '(empty)'}</pre>
      </div>

      {d.music && (
        <div className="flex flex-col gap-1.5">
          <span className={heading}>
            Track: {d.music.name}, {d.music.duration_s} s
          </span>
          <pre className={pre}>{d.music.lyrics || '(instrumental, no lyrics)'}</pre>
        </div>
      )}

      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1 text-[13px] leading-[1.45]">
        {facts
          .filter((f): f is [string, string] => !!f[1])
          .map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">{v}</dd>
            </div>
          ))}
      </dl>

      <div className="flex flex-col gap-1.5">
        <span className={heading}>Files sent, in slot order ({files.length})</span>
        {files.length === 0 ? (
          <p className="m-0 text-[13px] text-faint">This job sends no pictures or audio.</p>
        ) : (
          <ul className="m-0 flex list-none flex-wrap gap-3 p-0">
            {files.map((f) => (
              <li key={`${f.word}${f.slot}`} className="flex w-[150px] flex-col gap-1 text-[12px]">
                {f.mime.startsWith('image/') ? (
                  <Pic
                    src={f.url}
                    alt={`${f.word} ${f.slot}, ${f.filename}`}
                    className="aspect-square w-full rounded-md bg-surface object-cover"
                  />
                ) : f.mime.startsWith('video/') ? (
                  <video
                    src={f.url}
                    controls
                    muted
                    preload="metadata"
                    aria-label={`${f.word}, ${f.filename}`}
                    className="aspect-square w-full rounded-md bg-surface"
                  />
                ) : (
                  <audio src={f.url} controls preload="none" className="w-full" />
                )}
                <span className="font-medium">
                  {f.word} {f.slot}
                  {f.word === 'Picture' && j.type === 'shot' && (
                    <span className="font-normal text-faint"> = &lt;Subject {f.slot}&gt;</span>
                  )}
                </span>
                <span className="text-muted [overflow-wrap:anywhere]">{f.filename}</span>
                <span className="text-faint [overflow-wrap:anywhere]">
                  {f.node_title ? `Into ${f.node_title}` : 'The workflow has no slot for it'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <span className={heading}>Where each value goes in the workflow</span>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead className="text-muted">
              <tr>
                <th className="py-1 pr-3 font-medium">Value</th>
                <th className="py-1 pr-3 font-medium">Node</th>
                <th className="py-1 pr-3 font-medium">Input</th>
                <th className="py-1 font-medium">Sent</th>
              </tr>
            </thead>
            <tbody>
              {d.placements.map((p, i) => (
                <tr key={i} className="border-t border-line align-top">
                  <td className="py-1 pr-3">{p.what}</td>
                  <td className="py-1 pr-3">
                    {p.node_title} <span className="text-faint">#{p.node_id}</span>
                  </td>
                  <td className="py-1 pr-3 font-mono">{p.input}</td>
                  <td
                    className={`py-1 font-mono [overflow-wrap:anywhere] ${p.empty ? 'text-faint' : ''}`}
                  >
                    {shown(p, j.prompt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <details className="flex flex-col gap-1.5">
        <summary className="cursor-pointer text-[13px] text-accent">
          {d.graph_source === 'sent'
            ? 'ComfyUI workflow sent to the pod'
            : 'ComfyUI workflow this job sends'}
        </summary>
        <p className="mt-1.5 mb-1.5 text-[12px] text-faint">
          {d.graph_source === 'sent'
            ? 'Exactly what went to the pod, in API format. Load it in ComfyUI to run it by hand.'
            : j.started_at
              ? 'Made again from the job’s saved values: it went out before the studio kept a copy. File names on the pod may differ.'
              : 'Made from the job’s saved values: this is what it sends when a pod takes it.'}
        </p>
        <div className="mb-1.5 flex flex-wrap gap-2">
          <button
            type="button"
            className={small}
            onClick={() => copy('workflow', JSON.stringify(d.graph, null, 2))}
          >
            {copied === 'workflow' ? 'Copied' : 'Copy workflow'}
          </button>
          <button type="button" className={small} onClick={() => download(d)}>
            Download .json
          </button>
        </div>
        <pre className={pre}>{JSON.stringify(d.graph, null, 2)}</pre>
      </details>
    </section>
  );
}
