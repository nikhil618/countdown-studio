import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  WorkflowPurpose,
  isShotPurpose,
  type Job,
  type Pod,
  type WorkflowDetail,
  type WorkflowFamily,
  type WorkflowMapping,
} from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import {
  Chip,
  ErrorText,
  PURPOSE_LABEL,
  PurposeNote,
  Working,
  btnPrimary,
  btnLink,
  btnQuiet,
  input,
  mono,
  select,
} from '../components/ui';
import { Pic } from '../components/Pic';
import { Spinner } from '../components/Spinner';

type Tab = 'builtin' | 'custom';

/** Reads a dropped workflow file, accepting the studio's wrapper format too. */
async function readWorkflowFile(f: File): Promise<Record<string, unknown>> {
  const json = JSON.parse(await f.text()) as Record<string, unknown>;
  return (json.graph as Record<string, unknown> | undefined) ?? json;
}

export function WorkflowsScreen() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>('custom');
  const [purpose, setPurpose] = useState<WorkflowPurpose | 'all'>('all');
  const [picked, setPicked] = useState<string>();
  const [version, setVersion] = useState<Record<string, string>>({});
  const [news, setNews] = useState<string>();

  const families = useQuery({ queryKey: ['workflows'], queryFn: api.workflows });
  const defaults = useQuery({ queryKey: ['defaults'], queryFn: api.defaults });
  const all = families.data ?? [];
  const inTab = all.filter((f) => f.source === tab);
  const shown = inTab.filter((f) => purpose === 'all' || f.purpose === purpose);
  const fam = all.find((f) => f.family === picked) ?? shown[0] ?? all[0];
  const workflowId = fam ? (version[fam.family] ?? fam.live.id) : undefined;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['workflows'] });
    void qc.invalidateQueries({ queryKey: ['workflow'] });
    void qc.invalidateQueries({ queryKey: ['defaults'] });
  };

  const uploadNew = useMutation({
    mutationFn: async (f: File) =>
      api.createWorkflow({
        name: f.name.replace(/\.json$/i, ''),
        purpose: purpose === 'all' ? 'shot_video' : purpose,
        filename: f.name,
        graph: await readWorkflowFile(f),
      }),
    onSuccess: (w) => {
      setTab('custom');
      setPicked(w.family);
      setNews(
        `${w.filename} was added as a ${PURPOSE_LABEL[w.purpose].toLowerCase()} workflow. Check its connections, then test it.`,
      );
      refresh();
    },
  });

  const isDefault = (f: WorkflowFamily) =>
    f.default_for.some((d) => d.scope === 'global') || defaults.data?.[f.purpose] === f.live.id;

  return (
    <main className="flex flex-1 flex-wrap">
      <section
        aria-label="All workflows"
        className="flex min-w-0 flex-[1_1_300px] flex-col gap-3.5 border-r border-line px-6 pt-5 pb-8"
      >
        <h1 className="m-0 text-2xl font-medium tracking-tight">Workflows</h1>
        <div role="group" aria-label="Source" className="flex rounded-[10px] bg-[#232532] p-[3px]">
          {(
            [
              ['builtin', 'Built-in'],
              ['custom', 'Custom'],
            ] as const
          ).map(([k, l]) => (
            <button
              key={k}
              type="button"
              aria-pressed={tab === k}
              onClick={() => setTab(k)}
              className={`min-h-10 flex-1 rounded-lg text-sm font-medium ${tab === k ? 'bg-[#423a6a] text-ink' : 'text-muted'}`}
            >
              {l}{' '}
              <span className="font-normal text-muted">
                {all.filter((f) => f.source === k).length}
              </span>
            </button>
          ))}
        </div>
        <div className="flex flex-col gap-1.5">
          <span id="purpose-label" className="text-[13px] text-muted">
            Purpose
          </span>
          <div role="group" aria-labelledby="purpose-label" className="flex flex-wrap gap-1.5">
            <Chip on={purpose === 'all'} onClick={() => setPurpose('all')}>
              All
            </Chip>
            {WorkflowPurpose.options.map((p) => (
              <Chip key={p} on={purpose === p} onClick={() => setPurpose(p)}>
                {PURPOSE_LABEL[p]}
              </Chip>
            ))}
          </div>
        </div>
        {families.isPending && <Spinner label="Loading workflows" />}
        <div className="-mx-2 flex flex-col gap-1">
          {shown.map((f) => (
            <button
              key={f.family}
              type="button"
              aria-pressed={f.family === fam?.family}
              onClick={() => setPicked(f.family)}
              className={`flex min-h-15 items-center justify-between gap-2 rounded-lg px-3 py-2 text-left ${f.family === fam?.family ? 'bg-[#423a6a]' : 'hover:bg-white/5'}`}
            >
              <span className="min-w-0 text-[15px] leading-snug">
                {f.name}
                <br />
                <span className="text-[13px] text-muted">
                  {PURPOSE_LABEL[f.purpose]},{' '}
                  {f.source === 'builtin'
                    ? `release ${f.live.version}`
                    : `v${f.live.version} in use`}
                </span>
              </span>
              <span className="flex-none text-[13px] text-accent">
                {isDefault(f) ? 'Default' : ''}
              </span>
            </button>
          ))}
          {families.isSuccess && shown.length === 0 && (
            <p className="m-0 px-3 py-2 text-sm text-muted">
              {tab === 'custom'
                ? `No custom ${purpose === 'all' ? '' : PURPOSE_LABEL[purpose].toLowerCase() + ' '}workflows yet. Duplicate a built-in one or upload your own.`
                : 'No built-in workflows for this purpose. Files in workflows/builtin/ in the repo show up here.'}
            </p>
          )}
        </div>
        {news && (
          <p role="status" className="m-0 text-[13px] text-[#cfd3e5]">
            {news}
          </p>
        )}
        <ErrorText error={uploadNew.error} />
        <label className={`${btnQuiet} relative self-start border-accent-strong!`}>
          Upload a custom workflow
          <input
            type="file"
            accept=".json,application/json"
            className="absolute inset-0 cursor-pointer opacity-0"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) uploadNew.mutate(f);
            }}
          />
        </label>
        <p className="mt-auto mb-0 text-[13px] text-muted">
          Built-in workflows come with the studio, already connected, and update with it. Duplicate
          one to change it. Export from ComfyUI with Export (API).
        </p>
      </section>
      {fam && workflowId ? (
        <Selected
          key={workflowId}
          fam={fam}
          workflowId={workflowId}
          pickVersion={(id) => setVersion((v) => ({ ...v, [fam.family]: id }))}
          isDefault={defaults.data?.[fam.purpose] === workflowId}
          families={all}
          globalDefaults={defaults.data}
          onNews={setNews}
          onDuplicated={(w) => {
            setTab('custom');
            setPicked(w.family);
          }}
        />
      ) : (
        <section className="flex-[999_1_560px] px-6 pt-5 text-muted">
          {families.isLoading ? 'Loading…' : 'Upload a workflow to start.'}
        </section>
      )}
    </main>
  );
}

function Selected({
  fam,
  workflowId,
  pickVersion,
  isDefault,
  families,
  globalDefaults,
  onNews,
  onDuplicated,
}: {
  fam: WorkflowFamily;
  workflowId: string;
  pickVersion: (id: string) => void;
  isDefault: boolean;
  families: WorkflowFamily[];
  globalDefaults: Record<string, string | null> | undefined;
  onNews: (s: string) => void;
  onDuplicated: (w: WorkflowDetail) => void;
}) {
  const qc = useQueryClient();
  const wf = useQuery({
    queryKey: ['workflow', workflowId],
    queryFn: () => api.workflow(workflowId),
  });
  const pods = useQuery({ queryKey: ['pods'], queryFn: api.pods });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['workflows'] });
    void qc.invalidateQueries({ queryKey: ['workflow'] });
    void qc.invalidateQueries({ queryKey: ['defaults'] });
  };
  const builtin = fam.source === 'builtin';
  const plow = PURPOSE_LABEL[fam.purpose].toLowerCase();

  const duplicate = useMutation({
    mutationFn: () => api.duplicateWorkflow(workflowId),
    onSuccess: (w) => {
      onNews(`${w.name} is ready to change. Its connections came with it.`);
      onDuplicated(w);
      refresh();
    },
  });
  const makeDefault = useMutation({
    mutationFn: () => api.setDefault(fam.purpose, workflowId),
    onSuccess: () => {
      onNews(`${fam.name} is now the default for ${plow}.`);
      refresh();
    },
  });
  const uploadVersion = useMutation({
    mutationFn: async (f: File) =>
      api.createWorkflow({
        name: fam.name,
        purpose: fam.purpose,
        filename: f.name,
        family: fam.family,
        graph: await readWorkflowFile(f),
      }),
    onSuccess: (w) => {
      onNews(`${w.filename} is now v${w.version} of ${fam.name}.`);
      pickVersion(w.id);
      refresh();
    },
  });
  const use = useMutation({
    mutationFn: () => api.useWorkflow(workflowId),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api.deleteWorkflow(workflowId),
    onSuccess: () => {
      onNews(`${fam.name} was removed.`);
      refresh();
    },
  });

  const w = wf.data;
  const v = fam.versions.find((x) => x.id === workflowId);
  const vName = builtin ? `Release ${v?.version ?? ''}` : `v${v?.version ?? ''}`;

  return (
    <>
      <section
        aria-label="Selected workflow"
        className="flex min-w-0 flex-[999_1_560px] flex-col gap-4 px-6 pt-5 pb-8"
      >
        <div className="flex flex-wrap items-start justify-between gap-x-5 gap-y-3">
          <div className="flex min-w-0 flex-col gap-1.5">
            <h2 className="m-0 text-xl font-medium">{fam.name}</h2>
            <p className={`m-0 ${mono} break-all text-muted`}>{w?.filename}</p>
            <div className="relative flex flex-wrap gap-1.5 text-[13px] text-[#cfd3e5]">
              <span className="rounded-xl bg-[#2b2d3d] px-2.5 py-0.5">
                {builtin ? 'Built-in' : 'Custom'}
              </span>
              <span className="inline-flex items-center gap-1 rounded-xl bg-[#2b2d3d] py-0.5 pr-1 pl-2.5">
                {PURPOSE_LABEL[fam.purpose]}
                <PurposeNote purpose={fam.purpose} inRow />
              </span>
              <span className="rounded-xl bg-[#2b2d3d] px-2.5 py-0.5">
                {isShotPurpose(fam.purpose)
                  ? 'Makes video'
                  : fam.purpose === 'music'
                    ? 'Makes music'
                    : 'Makes pictures'}
              </span>
              {isDefault && (
                <span className="rounded-xl bg-[#423a6a] px-2.5 py-0.5 text-ink">
                  Default for {plow}
                </span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={`${btnQuiet} border-accent-strong!`}
              onClick={() => duplicate.mutate()}
            >
              Duplicate
            </button>
            <button
              type="button"
              className={isDefault ? `${btnQuiet} border-accent-strong!` : btnPrimary}
              disabled={isDefault || !w?.tested || makeDefault.isPending}
              title={w && !w.tested ? 'Run a test render first' : undefined}
              onClick={() => makeDefault.mutate()}
            >
              {isDefault ? `Default for ${plow}` : `Make default for ${plow}`}
            </button>
          </div>
        </div>
        <ErrorText error={duplicate.error ?? makeDefault.error ?? remove.error} />

        <div className="flex flex-col gap-2 border-b border-line pb-4">
          <h3 className="m-0 text-[15px] font-medium">Versions</h3>
          {builtin ? (
            <p className="m-0 text-sm text-[#cfd3e5]">
              Release {fam.live.version}, shipped with the studio. It is read-only and updates when
              the studio does. Duplicate it to make changes.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                {fam.versions.slice(0, 6).map((x) => (
                  <button
                    key={x.id}
                    type="button"
                    aria-pressed={x.id === workflowId}
                    onClick={() => pickVersion(x.id)}
                    className={`flex min-h-13 flex-col items-start justify-center rounded-lg border px-3.5 py-1 text-left ${x.id === workflowId ? 'border-accent-strong bg-[#423a6a]' : 'border-surface'}`}
                  >
                    <span className="text-sm font-medium">v{x.version}</span>
                    <span className={`text-xs ${x.live ? 'text-accent' : 'text-muted'}`}>
                      {x.live ? 'In use' : x.tested ? 'Tested' : 'Not tested'}
                    </span>
                  </button>
                ))}
                <label className="relative inline-flex min-h-11 cursor-pointer items-center px-3 text-sm font-medium text-accent">
                  Upload a new version
                  <input
                    type="file"
                    accept=".json,application/json"
                    className="absolute inset-0 cursor-pointer opacity-0"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) uploadVersion.mutate(f);
                    }}
                  />
                </label>
              </div>
              <ErrorText error={uploadVersion.error} />
              <p className="m-0 text-[13px] text-muted">
                {fam.from_family &&
                  `Duplicated from ${families.find((f) => f.family === fam.from_family)?.name ?? 'a built-in workflow'}. `}
                Export from ComfyUI in API format. Old versions are kept, so any take can be made
                again.
              </p>
            </>
          )}
        </div>

        {w ? (
          <MappingTable key={w.id} w={w} locked={builtin} vName={vName} />
        ) : (
          <ErrorText error={wf.error} />
        )}

        {!builtin && (
          <button
            type="button"
            className={`${btnLink} self-start`}
            disabled={isDefault || remove.isPending}
            title={isDefault ? 'Pick another default first' : undefined}
            onClick={() => {
              if (confirm(`Remove ${fam.name} and all its versions?`)) remove.mutate();
            }}
          >
            Remove this workflow
          </button>
        )}
      </section>
      <aside
        aria-label="Test and defaults"
        className="flex min-w-0 flex-[1_1_340px] flex-col gap-3.5 border-l border-line bg-[#1b1d2c] px-6 pt-5 pb-8"
      >
        {w && <TestPanel w={w} builtin={builtin} use={use} />}
        <div className="flex flex-col gap-2.5 border-t border-line pt-4">
          <h3 className="m-0 text-[15px] font-medium">Default for each purpose</h3>
          {WorkflowPurpose.options.map((p) => {
            const id = globalDefaults?.[p];
            const f = families.find((x) => x.versions.some((y) => y.id === id));
            const ver = f?.versions.find((y) => y.id === id);
            return (
              <div key={p} className="relative flex items-baseline justify-between gap-3 text-sm">
                <span className="flex-none">
                  {PURPOSE_LABEL[p]} <PurposeNote purpose={p} inRow />
                </span>
                <span className="min-w-0 text-right text-[#cfd3e5]">
                  {f
                    ? `${f.name}, ${f.source === 'builtin' ? 'built-in' : `v${ver?.version}`}`
                    : 'Not set'}
                </span>
              </div>
            );
          })}
          <p className="m-0 text-[13px] text-muted">
            These apply to every project. A project can pick its own in{' '}
            <Link to="/settings">Settings</Link>.
          </p>
        </div>
        <PodChecks pods={pods.data ?? []} workflowId={workflowId} />
      </aside>
    </>
  );
}

function PodChecks({ pods, workflowId }: { pods: Pod[]; workflowId: string }) {
  return (
    <div className="flex flex-col gap-2.5 border-t border-line pt-4">
      <h3 className="m-0 text-[15px] font-medium">Nodes and models on your pods</h3>
      {pods.length === 0 && (
        <p className="m-0 text-sm text-muted">
          No pods yet. Add one in <Link to="/settings">Settings</Link>.
        </p>
      )}
      {pods.map((p) => {
        const c = p.checks?.find((x) => x.workflow_id === workflowId);
        let text = 'Not checked yet. Use Check in Settings.';
        let warn = false;
        if (p.state !== 'ready' && p.state !== 'unknown') {
          text = 'Not answering, so not checked';
          warn = true;
        } else if (c) {
          const missing = [...c.missing_nodes, ...c.missing_models];
          text = missing.length ? `Missing ${missing.join(', ')}` : 'Has everything';
          warn = missing.length > 0;
        }
        return (
          <div key={p.id} className="flex justify-between gap-3 text-sm">
            <span className="flex-none">{p.name}</span>
            <span
              className={`min-w-0 text-right break-words ${warn ? 'text-warn' : 'text-[#cfd3e5]'}`}
            >
              {text}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function TestPanel({
  w,
  builtin,
  use,
}: {
  w: WorkflowDetail;
  builtin: boolean;
  use: { mutate: () => void; isPending: boolean };
}) {
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState(
    w.kind === 'video'
      ? 'A slow push-in on a rain-soaked neon alley at night.'
      : w.kind === 'audio'
        ? 'Cinematic orchestral build, soft strings and piano, 90 BPM, hopeful.'
        : 'A character turnaround on a plain grey background.',
  );
  const [jobId, setJobId] = useState<string>();
  const run = useMutation({
    mutationFn: () =>
      api.testWorkflow(w.id, w.kind === 'audio' ? { prompt, duration_s: 15 } : { prompt }),
    onSuccess: (j) => setJobId(j.id),
  });
  const job = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => api.job(jobId!),
    enabled: !!jobId,
    refetchInterval: (q) => (isActive(q.state.data) ? 2000 : false),
  });
  const j = job.data;
  const going = run.isPending || isActive(j);
  const finished = j?.status === 'succeeded';
  useEffect(() => {
    // A successful test marks the version tested; refresh what shows that.
    if (!finished) return;
    void qc.invalidateQueries({ queryKey: ['workflows'] });
    void qc.invalidateQueries({ queryKey: ['workflow', w.id] });
  }, [finished, qc, w.id]);
  const out = j?.outputs[0];
  const thing = w.kind === 'video' ? 'clip' : w.kind === 'audio' ? 'track' : 'picture';
  const note = going
    ? `Rendering${j?.pod_name ? ` on ${j.pod_name}` : ''}. The ${thing} shows here when it’s done.${j?.status === 'queued' ? ' Waiting for a pod with room.' : ''}`
    : j?.status === 'failed'
      ? `The test failed: ${j.error}`
      : j?.status === 'succeeded'
        ? `v${w.version} works. The test came back.`
        : builtin
          ? 'Built-in workflows are tested before each release.'
          : w.live
            ? `v${w.version} is what this workflow uses now.`
            : w.tested
              ? `v${w.version} works. The test came back.`
              : `Render one short test with v${w.version} before you trust it with a batch.`;

  return (
    <>
      <h2 className="m-0 text-xl font-medium">Test render</h2>
      <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-[#262837]">
        {out &&
          (out.mime.startsWith('audio/') ? (
            <audio
              src={out.url}
              controls
              aria-label="Test track"
              className="absolute inset-x-4 top-1/2 w-[calc(100%-2rem)] -translate-y-1/2"
            />
          ) : out.mime.startsWith('video/') ? (
            <video
              src={out.url}
              controls
              loop
              className="absolute inset-0 h-full w-full object-cover"
            />
          ) : (
            <Pic
              src={out.url}
              side={1280}
              alt="Test result"
              className="absolute inset-0 h-full w-full object-cover"
            />
          ))}
        {going && (
          <div className="absolute inset-x-0 bottom-0">
            <Working />
          </div>
        )}
      </div>
      <p
        aria-live="polite"
        className={`m-0 text-[15px] ${j?.status === 'failed' ? 'text-warn' : ''}`}
      >
        {note}
      </p>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Test prompt
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={2}
          className={`${input} py-2`}
        />
      </label>
      <ErrorText error={run.error} />
      <button
        type="button"
        className={w.tested ? `${btnQuiet} border-accent-strong!` : btnPrimary}
        disabled={going || w.mapping_problems.length > 0 || !prompt.trim()}
        onClick={() => run.mutate()}
      >
        {w.tested ? 'Test again' : 'Run a test render'}
      </button>
      {!builtin && (
        <button
          type="button"
          className={w.tested && !w.live ? btnPrimary : `${btnQuiet} border-accent-strong!`}
          disabled={w.live || !w.tested || w.mapping_problems.length > 0 || going || use.isPending}
          onClick={() => use.mutate()}
        >
          {w.live ? `v${w.version} is in use` : `Use v${w.version} from now on`}
        </button>
      )}
    </>
  );
}

const isActive = (j?: Job) =>
  !!j && ['queued', 'uploading', 'running', 'downloading'].includes(j.status);

// ---------- Mapping ----------

type Opt = { value: string; label: string };
type Row = {
  name: string;
  options: Opt[];
  value: string;
  optional?: boolean;
  eg: string;
  set: (m: WorkflowMapping, value: string) => WorkflowMapping;
};

const port = (v: string) => {
  const i = v.indexOf('.');
  return { node_id: v.slice(0, i), input: v.slice(i + 1) };
};
const key = (p?: { node_id: string; input: string }) => (p ? `${p.node_id}.${p.input}` : '');

function MappingTable({ w, locked, vName }: { w: WorkflowDetail; locked: boolean; vName: string }) {
  const qc = useQueryClient();
  const { projectId } = useCurrent();
  const [m, setM] = useState<WorkflowMapping>(w.mapping);
  const save = useMutation({
    mutationFn: (next: WorkflowMapping) => api.setMapping(w.id, next),
    onSuccess: (d) => {
      qc.setQueryData(['workflow', w.id], d);
      void qc.invalidateQueries({ queryKey: ['workflows'] });
    },
  });
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId && w.kind === 'video',
    retry: false,
  });
  const shot = project.data?.shots[0];
  const preview = useQuery({
    queryKey: ['preview', w.id, shot?.id, w.mapping],
    queryFn: () => api.previewShot(w.id, shot!.id),
    // Only shot workflows can preview a shot; the API refuses the rest.
    enabled: !!shot && isShotPurpose(w.purpose) && w.mapping_problems.length === 0,
    retry: false,
  });
  const ex = preview.data?.inputs;

  const nodes = w.analysis.nodes;
  const literal = (pred: (v: unknown, k: string) => boolean): Opt[] =>
    nodes.flatMap((n) =>
      Object.entries(n.literals)
        .filter(([k, v]) => pred(v, k))
        .map(([k]) => ({ value: `${n.id}.${k}`, label: `${n.title}, ${k}` })),
    );
  const textOpts = literal((v) => typeof v === 'string');
  const numOpts = literal((v) => typeof v === 'number');
  const sizeOpts = nodes
    .filter((n) => typeof n.literals.width === 'number' && typeof n.literals.height === 'number')
    .map((n) => ({ value: n.id, label: `${n.title}, size` }));
  const loaders = (list: { node_id: string; title: string }[], input: string) =>
    list.map((l) => ({ value: `${l.node_id}.${input}`, label: l.title }));
  const picOpts = loaders(w.analysis.image_loaders, 'image');
  const audOpts = loaders(w.analysis.audio_loaders, 'audio');
  const outOpts = w.analysis.outputs.map((o) => ({ value: o.node_id, label: o.title }));

  const one =
    (field: 'prompt' | 'frames' | 'duration' | 'lyrics' | 'seed' | 'batch') =>
    (mm: WorkflowMapping, v: string) => ({
      ...mm,
      [field]: v ? [port(v)] : [],
    });
  const slot = (field: 'pictures' | 'audios', i: number) => (mm: WorkflowMapping, v: string) => {
    const list = [...mm[field]];
    if (v) list[i] = port(v);
    else list.splice(i, 1);
    return { ...mm, [field]: list };
  };
  const video = w.kind === 'video';
  const audio = w.kind === 'audio';
  const rows: Row[] = [
    {
      name: audio ? 'Style' : 'Prompt',
      options: textOpts,
      value: key(m.prompt[0]),
      eg: ex
        ? ex.prompt.slice(0, 60) + (ex.prompt.length > 60 ? '…' : '')
        : audio
          ? 'Genre, mood, instruments, tempo'
          : 'The shot’s prompt',
      set: one('prompt'),
    },
    ...(audio
      ? [
          {
            name: 'Lyrics',
            options: textOpts,
            value: key(m.lyrics[0]),
            optional: true,
            eg: 'Empty for an instrumental',
            set: one('lyrics'),
          },
          {
            name: 'Length in seconds',
            options: numOpts,
            value: key(m.duration[0]),
            eg: '30',
            set: one('duration'),
          },
        ]
      : []),
    ...(audio
      ? []
      : [
          {
            name: 'Width and height',
            options: sizeOpts,
            value: m.size[0]?.node_id ?? '',
            optional: true,
            eg: ex ? `${ex.width} by ${ex.height}` : 'From the project’s frame shape',
            set: (mm: WorkflowMapping, v: string) => ({
              ...mm,
              size: v ? [{ node_id: v, width_input: 'width', height_input: 'height' }] : [],
            }),
          },
        ]),
    ...(video
      ? [
          {
            name: 'Frames',
            options: numOpts,
            value: key(m.frames[0]),
            eg:
              ex?.frames && shot
                ? `${ex.frames}, for ${shot.duration_s} seconds`
                : 'From the shot’s length',
            set: one('frames'),
          },
        ]
      : []),
    {
      name: 'Seed',
      options: numOpts,
      value: key(m.seed[0]),
      optional: true,
      eg: video ? 'A new one each take' : audio ? 'A new one each track' : 'A new one each look',
      set: one('seed'),
    },
    ...Array.from({ length: Math.max(picOpts.length, m.pictures.length) }, (_, i) => ({
      name: `Picture ${i + 1}`,
      options: picOpts,
      value: key(m.pictures[i]),
      optional: true,
      eg: ex ? (ex.pictures[i]?.filename ?? 'Empty, switched off') : 'A shot picture, in order',
      set: slot('pictures', i),
    })),
    ...Array.from({ length: Math.max(audOpts.length, m.audios.length) }, (_, i) => ({
      name: `Audio ${i + 1}`,
      options: audOpts,
      value: key(m.audios[i]),
      optional: true,
      eg: ex ? (ex.audios[i]?.filename ?? 'Empty, switched off') : 'A shot voice, in order',
      set: slot('audios', i),
    })),
    ...(!video && !audio
      ? [
          {
            name: 'Looks at once',
            options: numOpts,
            value: key(m.batch[0]),
            optional: true,
            eg: '1',
            set: one('batch'),
          },
        ]
      : []),
    {
      name: video ? 'Finished clip' : audio ? 'Finished track' : 'Finished picture',
      options: outOpts,
      value: m.output_node_id ?? '',
      eg: 'Saved to your disk',
      set: (mm, v) => ({ ...mm, output_node_id: v || null }),
    },
  ];
  const used = rows.map((r) => r.value).filter(Boolean);
  const twice = used.filter((x, i) => used.indexOf(x) !== i);
  const change = (next: WorkflowMapping) => {
    setM(next);
    save.mutate(next);
  };
  const problems = save.data?.mapping_problems ?? w.mapping_problems;

  return (
    <>
      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-[15px] font-medium">{vName}: where each thing goes</h3>
        <p className="m-0 text-[13px] text-muted">
          {locked
            ? 'Connected for you. Duplicate this workflow to point these at other nodes.'
            : `The studio fills these nodes for every ${video ? 'shot' : audio ? 'track' : 'asset'}. Everything else in your workflow stays as you built it.`}
        </p>
      </div>
      <div className="overflow-x-auto pb-2">
        <table className="w-full min-w-[500px] border-separate border-spacing-0 text-sm">
          <thead>
            <tr className="text-[13px] text-muted">
              <th
                scope="col"
                className="w-[22%] border-b border-white/12 py-2.5 pr-4 text-left font-normal"
              >
                From the studio
              </th>
              <th
                scope="col"
                className="w-[44%] border-b border-white/12 py-2.5 pr-4 text-left font-normal"
              >
                To this node
              </th>
              <th
                scope="col"
                className="w-[34%] border-b border-white/12 py-2.5 pr-4 text-left font-normal"
              >
                {shot && video ? `For ${shot.code} that is` : 'For example'}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <th
                  scope="row"
                  className="border-b border-white/12 py-2.5 pr-4 text-left font-normal"
                >
                  {r.name}
                </th>
                <td className="border-b border-white/12 py-2.5 pr-4">
                  <select
                    aria-label={`Node for ${r.name}`}
                    value={r.value}
                    disabled={locked}
                    onChange={(e) => change(r.set(m, e.target.value))}
                    className={`${select} ${twice.includes(r.value) ? 'border-warn!' : ''}`}
                  >
                    <option value="">{r.optional ? 'Not used' : 'Choose a node'}</option>
                    {r.options.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="border-b border-white/12 py-2.5 pr-4 break-words text-[#cfd3e5]">
                  {r.eg}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {video && (
        <div className="flex flex-wrap gap-3">
          {(
            [
              ['fps', 'Frames a second'],
              ['frame_multiple', 'Frames come in multiples of'],
              ['frame_offset', 'Plus'],
            ] as const
          ).map(([k, l]) => (
            <label
              key={k}
              className="flex min-w-0 flex-[1_1_150px] flex-col gap-1 text-[13px] text-muted"
            >
              {l}
              <input
                type="number"
                className={input}
                disabled={locked}
                defaultValue={m[k]}
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n !== m[k]) change({ ...m, [k]: n });
                }}
              />
            </label>
          ))}
        </div>
      )}
      <ErrorText error={save.error} />
      <p
        aria-live="polite"
        className={`m-0 text-sm ${twice.length || problems.length ? 'text-warn' : 'text-[#cfd3e5]'}`}
      >
        {twice.length
          ? `${rows.find((r) => r.value === twice[0])?.options.find((o) => o.value === twice[0])?.label ?? 'A node'} is picked twice. Give each row its own node.`
          : problems.length
            ? problems.join('. ') + '.'
            : 'Everything is connected.'}
      </p>
    </>
  );
}
