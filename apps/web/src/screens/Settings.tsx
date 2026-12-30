import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  LlmEffort,
  LlmProvider,
  PROVIDER_DEFAULTS,
  PROVIDER_LABEL,
  modelLabel,
  modelsFor,
  WorkflowPurpose,
  servesPurpose,
  type LlmSettingsView,
  type Pod,
  type WorkflowFamily,
} from '@studio/shared';
import { api } from '../api';
import { AddPodForm, NotSetUp, STATE, podMeta } from '../components/pods';
import { DiskSpace } from '../components/DiskSpace';
import { useCurrent } from '../state';
import {
  ErrorText,
  PURPOSE_LABEL,
  PurposeNote,
  btnLink,
  btnQuiet,
  input,
  mono,
  select,
} from '../components/ui';

const lbl = 'flex min-w-0 flex-col gap-1 text-[13px] text-muted';

export function SettingsScreen() {
  return (
    <main className="mx-auto box-border flex w-full max-w-[1240px] flex-wrap gap-x-12 gap-y-6 px-6 pt-5 pb-12">
      <nav aria-label="Settings sections" className="flex min-w-0 flex-[1_1_200px] flex-col gap-1">
        <h1 className="m-0 mb-3 text-2xl font-medium tracking-tight">Settings</h1>
        {[
          ['#llm', 'Cloud model'],
          ['#experimental', 'Experimental features'],
          ['#defaults', 'Workflow defaults'],
          ['#pods', 'Pods'],
          ['#studio', 'Time limits and backups'],
          ['#space', 'Disk space'],
        ].map(([href, l]) => (
          <a
            key={href}
            href={href}
            className="flex min-h-11 items-center rounded-lg px-3 text-[15px] text-ink! no-underline hover:bg-white/5"
          >
            {l}
          </a>
        ))}
        <p className="mx-3 mt-3 mb-0 text-[13px] text-muted">
          Changes save as you make them. Keys and passwords stay in your .env file and are never
          shown here.
        </p>
      </nav>
      <div className="flex min-w-0 flex-[999_1_640px] flex-col gap-10">
        <CloudModel />
        <Experimental />
        <Defaults />
        <Pods />
        <Studio />
        <DiskSpace />
      </div>
    </main>
  );
}

const EFFORT_LABEL: Record<LlmEffort, string> = {
  low: 'Low, fastest',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max, slowest',
};

function CloudModel() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['llm'], queryFn: api.llmSettings });
  const save = useMutation({
    mutationFn: api.setLlmSettings,
    onSuccess: (v) => qc.setQueryData(['llm'], v),
  });
  const test = useMutation({ mutationFn: api.testLlm });
  const clear = useMutation({ mutationFn: api.clearDebug });
  const s = q.data;
  const [keyEnv, setKeyEnv] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const put = (patch: Partial<Omit<LlmSettingsView, 'key_set'>>) => {
    test.reset();
    save.mutate(patch);
  };
  const list = s ? modelsFor(s.provider) : [];
  const smallModels =
    !s || s.small_model === 'same' || list.some((m) => m.id === s.small_model)
      ? list
      : [...list, { id: s.small_model, label: s.small_model }];
  const router = s?.provider === 'openrouter';

  return (
    <section id="llm" aria-labelledby="llm-h" className="flex flex-col gap-3.5">
      <div className="flex flex-col gap-0.5">
        <h2 id="llm-h" className="m-0 text-xl font-medium">
          Cloud model
        </h2>
        <p className="m-0 text-[13px] text-muted">
          The Director, the asset builder and every job on <Link to="/prompts">Prompts</Link> use
          this. It is the only work that leaves this computer besides renders.
        </p>
      </div>
      {!s ? (
        <ErrorText error={q.error} />
      ) : (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
            <label className={lbl}>
              Provider
              <select
                className={select}
                value={s.provider}
                onChange={(e) => put({ provider: e.target.value as LlmProvider })}
              >
                {LlmProvider.options.map((p) => (
                  <option key={p} value={p}>
                    {PROVIDER_LABEL[p]}
                  </option>
                ))}
              </select>
            </label>
            <label className={lbl}>
              Model
              <input
                className={`${input} ${mono}`}
                list="llm-models"
                value={model ?? s.model}
                spellCheck={false}
                aria-describedby="llm-model-name"
                onChange={(e) => setModel(e.target.value)}
                onBlur={() => {
                  const m = model?.trim();
                  if (m && m !== s.model) put({ model: m });
                  setModel(null);
                }}
              />
              <datalist id="llm-models">
                {list.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </datalist>
              <span id="llm-model-name" className="text-xs">
                {modelLabel(s.provider, s.model)}
              </span>
            </label>
            <label className={lbl}>
              Model for small jobs
              <select
                className={select}
                value={s.small_model}
                onChange={(e) => put({ small_model: e.target.value })}
              >
                <option value="same">Same as above</option>
                {smallModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={lbl}>
              Effort
              <select
                className={select}
                value={s.effort}
                onChange={(e) => put({ effort: e.target.value as LlmEffort })}
              >
                {LlmEffort.options.map((e) => (
                  <option key={e} value={e}>
                    {EFFORT_LABEL[e]}
                  </option>
                ))}
              </select>
            </label>
            <label className={lbl}>
              Key name in .env
              <input
                className={`${input} ${mono}`}
                value={keyEnv ?? s.key_env}
                placeholder={PROVIDER_DEFAULTS[s.provider].key_env}
                spellCheck={false}
                onChange={(e) => setKeyEnv(e.target.value.toUpperCase())}
                onBlur={() => {
                  if (keyEnv !== null && keyEnv !== s.key_env) put({ key_env: keyEnv });
                  setKeyEnv(null);
                }}
              />
            </label>
            <label className={lbl}>
              Steps per Director turn
              <input
                className={input}
                type="number"
                min={1}
                max={40}
                value={s.max_steps}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (n >= 1 && n <= 40) put({ max_steps: n });
                }}
              />
            </label>
          </div>
          <p className="m-0 text-[13px] text-muted">
            {s.key_env === ''
              ? router
                ? 'OpenRouter needs a key name, for example OPENROUTER_API_KEY.'
                : 'No key name: the sign-in from ant auth login on this computer is used.'
              : s.key_set
                ? `${s.key_env} is set in .env.`
                : router
                  ? `${s.key_env} is not set in .env yet. Add your OpenRouter key there and restart.`
                  : `${s.key_env} is not set in .env yet. Add it and restart, or clear the name to use ant auth login.`}{' '}
            {router
              ? 'Type any OpenRouter model name. Prompt caching works on Claude models only, and other models may handle tools and thinking less well.'
              : 'If a request is declined by the model, it is retried once on a fallback model.'}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className={btnQuiet}
              disabled={test.isPending}
              onClick={() => test.mutate()}
            >
              {test.isPending ? 'Testing…' : 'Test the connection'}
            </button>
            {test.data && (
              <p
                role="status"
                className={`m-0 text-sm ${test.data.ok ? 'text-accent-soft' : 'text-warn'}`}
              >
                {test.data.message}
              </p>
            )}
            <ErrorText error={save.error ?? test.error} />
          </div>
          <div className="flex flex-col gap-2 border-t border-line pt-3.5">
            <label className="flex min-h-11 cursor-pointer items-center gap-3 text-[15px]">
              <input
                type="checkbox"
                role="switch"
                aria-checked={s.debug}
                className="size-[18px] flex-none accent-accent"
                checked={s.debug}
                onChange={(e) => put({ debug: e.target.checked })}
              />
              Debug mode
            </label>
            <p className="m-0 text-[13px] text-muted">
              {s.debug
                ? 'On. Each model call keeps the exact system prompt and messages it sent. Open “Debug: prompts sent” under a Director reply, or in the asset builder, to read them. The newest 500 calls are kept on this computer.'
                : 'Shows the exact system prompt and messages sent to the model under each Director reply. Nothing is kept while it is off.'}
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={btnQuiet}
                disabled={clear.isPending}
                onClick={() => clear.mutate()}
              >
                Clear kept prompts
              </button>
              {clear.isSuccess && (
                <span role="status" className="text-sm text-muted">
                  Cleared.
                </span>
              )}
              <ErrorText error={clear.error} />
            </div>
          </div>
        </>
      )}
    </section>
  );
}

/** Features still being tried out, off until switched on. */
function Experimental() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['llm'], queryFn: api.llmSettings });
  const save = useMutation({
    mutationFn: (experimental: boolean) => api.setLlmSettings({ experimental }),
    onSuccess: (v) => qc.setQueryData(['llm'], v),
  });
  const on = !!q.data?.experimental;
  return (
    <section id="experimental" aria-labelledby="experimental-h" className="flex flex-col gap-2">
      <h2 id="experimental-h" className="m-0 text-xl font-medium">
        Experimental features
      </h2>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-[15px]">
        <input
          type="checkbox"
          role="switch"
          aria-checked={on}
          className="size-[18px] flex-none accent-accent"
          checked={on}
          disabled={!q.data || save.isPending}
          onChange={(e) => save.mutate(e.target.checked)}
        />
        Storyboards and blockouts
      </label>
      <p className="m-0 text-[13px] text-muted">
        Adds storyboards to Direct and the Library, and blockouts to each shot. While this is off,
        the ones you made are kept, and a shot whose renders already follow one still shows it, so
        you can stop using it there.
      </p>
      <ErrorText error={q.error ?? save.error} />
    </section>
  );
}

function familyOptions(families: WorkflowFamily[], purpose: WorkflowPurpose) {
  return families
    .filter((f) => servesPurpose(f.purpose, purpose))
    .map((f) => ({
      id: f.live.id,
      label: `${f.name}, ${f.source === 'builtin' ? 'built-in' : `v${f.live.version}`}`,
      ids: f.versions.map((v) => v.id),
    }));
}

function Defaults() {
  const qc = useQueryClient();
  const { projectId } = useCurrent();
  const families = useQuery({ queryKey: ['workflows'], queryFn: api.workflows });
  const global = useQuery({ queryKey: ['defaults'], queryFn: api.defaults });
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const projDefaults = useQuery({
    queryKey: ['defaults', 'project', projectId],
    queryFn: () => api.projectDefaults(projectId!),
    enabled: !!project.data,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['defaults'] });
    void qc.invalidateQueries({ queryKey: ['workflows'] });
  };
  const setGlobal = useMutation({
    mutationFn: (a: { purpose: WorkflowPurpose; id: string | null }) =>
      api.setDefault(a.purpose, a.id),
    onSuccess: refresh,
  });
  const setProject = useMutation({
    mutationFn: (a: { purpose: WorkflowPurpose; id: string | null }) =>
      api.setProjectDefault(projectId!, a.purpose, a.id),
    onSuccess: refresh,
  });
  const name = project.data?.project.name;
  // Show a pinned older version as its family's option.
  const optionFor = (opts: ReturnType<typeof familyOptions>, id: string | null | undefined) =>
    opts.find((o) => o.ids.includes(id ?? ''))?.id ?? '';

  return (
    <section
      id="defaults"
      aria-labelledby="def-h"
      className="flex flex-col gap-3.5 border-t border-line pt-8"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id="def-h" className="m-0 text-xl font-medium">
          Workflow defaults
        </h2>
        <p className="m-0 text-[13px] text-muted">
          Which workflow each kind of job uses. Upload, duplicate and test them on{' '}
          <Link to="/workflows">Workflows</Link>.
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] border-separate border-spacing-0 text-sm">
          <thead>
            <tr className="text-[13px] text-muted">
              <th
                scope="col"
                className="w-[22%] border-b border-white/12 py-2.5 pr-4 text-left font-normal"
              >
                Purpose
              </th>
              <th
                scope="col"
                className="w-[39%] border-b border-white/12 py-2.5 pr-4 text-left font-normal"
              >
                Every project
              </th>
              {name && (
                <th
                  scope="col"
                  className="w-[39%] border-b border-white/12 py-2.5 pr-4 text-left font-normal"
                >
                  {name}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {WorkflowPurpose.options.map((p) => {
              const opts = familyOptions(families.data ?? [], p);
              const own = projDefaults.data?.project[p];
              return (
                <tr key={p}>
                  <th
                    scope="row"
                    className="border-b border-white/12 py-2.5 pr-4 text-left font-normal"
                  >
                    {PURPOSE_LABEL[p]} <PurposeNote purpose={p} />
                  </th>
                  <td className="border-b border-white/12 py-2.5 pr-4">
                    <select
                      aria-label={`Default ${PURPOSE_LABEL[p]} workflow for every project`}
                      className={select}
                      value={optionFor(opts, global.data?.[p])}
                      onChange={(e) => setGlobal.mutate({ purpose: p, id: e.target.value || null })}
                    >
                      <option value="">Not set</option>
                      {opts.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  {name && (
                    <td className="border-b border-white/12 py-2.5 pr-4">
                      <select
                        aria-label={`${PURPOSE_LABEL[p]} workflow for ${name}`}
                        className={`${select} ${own ? 'border-accent-strong!' : ''}`}
                        value={optionFor(opts, own)}
                        onChange={(e) =>
                          setProject.mutate({ purpose: p, id: e.target.value || null })
                        }
                      >
                        <option value="">Same as every project</option>
                        {opts.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ErrorText error={setGlobal.error ?? setProject.error} />
      <p className="m-0 text-[13px] text-muted">
        Every take records the workflow and version it ran with, so changing a default never changes
        old takes.
      </p>
    </section>
  );
}

function Pods() {
  const qc = useQueryClient();
  const pods = useQuery({ queryKey: ['pods'], queryFn: api.pods, refetchInterval: 10_000 });
  const [news, setNews] = useState<string>();
  const list = pods.data ?? [];
  const nextN = list.length + 1;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['pods'] });
    void qc.invalidateQueries({ queryKey: ['health'] });
  };

  return (
    <section
      id="pods"
      aria-labelledby="pods-h"
      className="flex flex-col gap-3.5 border-t border-line pt-8"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id="pods-h" className="m-0 text-xl font-medium">
          Pods
        </h2>
        <p className="m-0 text-[13px] text-muted">
          Start each pod in RunPod, then add its ComfyUI address here. Live progress is on{' '}
          <Link to="/render">Render</Link>.
        </p>
      </div>
      <div className="flex flex-col">
        {list.map((p) => (
          <PodRow key={p.id} p={p} onNews={setNews} refresh={refresh} />
        ))}
      </div>
      <div className="rounded-[10px] bg-[#1b1d2c] px-5 py-4.5">
        <AddPodForm
          nextN={nextN}
          onAdded={(p) => {
            setNews(`${p.name} was added. Checking that it answers.`);
            refresh();
            setTimeout(refresh, 3000);
          }}
        />
      </div>
      {news && (
        <p role="status" className="m-0 text-sm text-[#cfd3e5]">
          {news}
        </p>
      )}
    </section>
  );
}

function PodRow({
  p,
  onNews,
  refresh,
}: {
  p: Pod;
  onNews: (s: string) => void;
  refresh: () => void;
}) {
  const patch = useMutation({
    mutationFn: (b: Parameters<typeof api.patchPod>[1]) => api.patchPod(p.id, b),
    onSuccess: refresh,
  });
  const check = useMutation({ mutationFn: () => api.checkPod(p.id), onSuccess: refresh });
  const remove = useMutation({
    mutationFn: () => api.deletePod(p.id),
    onSuccess: () => {
      onNews(`${p.name} was removed. It keeps running in RunPod until you stop it there.`);
      refresh();
    },
  });
  const [stateLabel, warn] = check.isPending ? ['Checking…', false] : STATE[p.state];
  return (
    <article className="flex flex-col gap-2.5 border-b border-line py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="m-0 text-[17px] font-medium">{p.name}</h3>
        <span className={`text-sm ${warn ? 'text-warn' : 'text-[#cfd3e5]'}`}>{stateLabel}</span>
      </div>
      <p className={`m-0 ${mono} break-all text-[#cfd3e5]`}>{p.url}</p>
      <div className="flex flex-wrap items-end gap-3">
        {p.auth !== 'none' && (
          <label className={`${lbl} flex-[3_1_200px]`}>
            {p.auth === 'bearer' ? 'Token name in .env' : 'Password name in .env'}
            <input
              className={`${input} ${mono}`}
              defaultValue={p.password_env}
              onBlur={(e) => {
                const v = e.target.value.trim().toUpperCase();
                if (v && v !== p.password_env) patch.mutate({ password_env: v });
              }}
            />
          </label>
        )}
        <label className={`${lbl} flex-[1_1_100px]`}>
          Shots at once
          <input
            type="number"
            min={1}
            max={16}
            className={input}
            defaultValue={p.max_concurrent}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (n >= 1 && n !== p.max_concurrent) patch.mutate({ max_concurrent: n });
            }}
          />
        </label>
        <label className={`${lbl} flex-[1_1_120px]`}>
          Dollars an hour
          <input
            type="number"
            min={0}
            step={0.01}
            className={input}
            placeholder="Not set"
            defaultValue={p.hourly_rate ?? ''}
            onBlur={(e) => {
              const v = e.target.value === '' ? null : Number(e.target.value);
              if (v !== p.hourly_rate) patch.mutate({ hourly_rate: v });
            }}
          />
        </label>
        <div className="flex gap-1">
          <button
            type="button"
            className={`${btnQuiet} border-accent-strong!`}
            disabled={check.isPending}
            onClick={() => check.mutate()}
          >
            Check
          </button>
          <button
            type="button"
            aria-label={`Remove ${p.name}`}
            className={btnLink}
            disabled={p.active_jobs > 0 || remove.isPending}
            onClick={() => remove.mutate()}
          >
            Remove
          </button>
        </div>
      </div>
      <ErrorText error={patch.error ?? check.error ?? remove.error} />
      <p className="m-0 text-[13px] text-muted">{podMeta(p)}</p>
      <NotSetUp p={p} />
      {p.memory && p.memory.warnings.length > 0 && (
        <ul
          aria-label={`Settings that unload models on ${p.name}`}
          className="m-0 flex flex-col gap-1 pl-5 text-[13px] text-[#f0c674]"
        >
          {p.memory.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
    </article>
  );
}

const mb = (n: number) =>
  n < 1_048_576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1_048_576).toFixed(1)} MB`;
const at = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const BACKUP_REASON = {
  auto: 'Automatic',
  manual: 'Backed up by you',
  upgrade: 'Before an upgrade',
  restore: 'Before a restore',
} as const;

/** A number box that saves when you leave it, if the value is in range. */
function NumberSetting({
  label: text,
  value,
  min,
  max,
  onSave,
  hint,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onSave: (n: number) => void;
  hint: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const n = Number(draft);
  const bad = draft !== null && (!Number.isInteger(n) || n < min || n > max);
  return (
    <label className={lbl}>
      {text}
      <input
        className={input}
        type="number"
        min={min}
        max={max}
        value={draft ?? value}
        aria-invalid={bad}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== null && !bad && n !== value) onSave(n);
          if (!bad) setDraft(null);
        }}
      />
      <span className={bad ? 'text-warn' : 'text-faint'}>
        {bad ? `Use a whole number from ${min} to ${max}.` : hint}
      </span>
    </label>
  );
}

function Studio() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['system-settings'], queryFn: api.systemSettings });
  const info = useQuery({ queryKey: ['system'], queryFn: api.system });
  const backups = useQuery({ queryKey: ['backups'], queryFn: api.backups });
  const save = useMutation({
    mutationFn: api.setSystemSettings,
    onSuccess: (v) => {
      qc.setQueryData(['system-settings'], v);
      void qc.invalidateQueries({ queryKey: ['backups'] });
    },
  });
  const now = useMutation({
    mutationFn: api.backupNow,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backups'] }),
  });
  const s = q.data;
  const b = backups.data;

  return (
    <section id="studio" aria-labelledby="studio-h" className="flex flex-col gap-3.5">
      <div className="flex flex-col gap-0.5">
        <h2 id="studio-h" className="m-0 text-xl font-medium">
          Renders and backups
        </h2>
        <p className="m-0 text-[13px] text-muted">
          The studio keeps everything in one database on this computer. It copies it on a timer, and
          before every upgrade.
        </p>
      </div>
      {!s ? (
        <ErrorText error={q.error} />
      ) : (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
          <NumberSetting
            label="Render time limit, minutes"
            value={s.render_timeout_min}
            min={5}
            max={1440}
            hint="A render running longer is stopped and marked failed."
            onSave={(n) => save.mutate({ render_timeout_min: n })}
          />
          <NumberSetting
            label="Back up every, hours"
            value={s.backup_every_hours}
            min={0}
            max={168}
            hint={
              s.backup_every_hours === 0
                ? 'Automatic backups are off.'
                : '0 turns automatic backups off.'
            }
            onSave={(n) => save.mutate({ backup_every_hours: n })}
          />
          <NumberSetting
            label="Backups to keep"
            value={s.backups_kept}
            min={1}
            max={200}
            hint="Older ones are removed. Upgrade backups are kept apart."
            onSave={(n) => save.mutate({ backups_kept: n })}
          />
        </div>
      )}
      {s && (
        <label className="flex min-h-11 cursor-pointer items-start gap-3 text-[15px]">
          <input
            type="checkbox"
            role="switch"
            aria-checked={s.fast_shots}
            className="mt-0.5 size-[18px] flex-none accent-accent"
            checked={s.fast_shots}
            onChange={(e) => save.mutate({ fast_shots: e.target.checked })}
          />
          <span>
            Faster H3 shots
            <br />
            <span className="text-[13px] text-muted">
              Skips the attention a clip barely needs, on pods with ComfyUI 0.48 or later. The
              picture comes out nearly the same, not exactly. You can switch it for one take on its
              Takes page.
            </span>
          </span>
        </label>
      )}
      {s && (
        <label className="flex min-h-11 cursor-pointer items-start gap-3 text-[15px]">
          <input
            type="checkbox"
            role="switch"
            aria-checked={s.draft_shots}
            className="mt-0.5 size-[18px] flex-none accent-accent"
            checked={s.draft_shots}
            onChange={(e) => save.mutate({ draft_shots: e.target.checked })}
          />
          <span>
            Render H3 shots as drafts
            <br />
            <span className="text-[13px] text-muted">
              Uses 8 steps with the speed LoRA, for trying prompts. Upscale the takes you pick on
              their Takes page. You can switch it for one take there too.
            </span>
          </span>
        </label>
      )}
      <ErrorText error={save.error} />

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className={btnQuiet}
          disabled={now.isPending}
          onClick={() => now.mutate()}
        >
          {now.isPending ? 'Backing up…' : 'Back up now'}
        </button>
        {b && (
          <p className="m-0 text-[13px] text-muted">
            {b.last_at ? `Last backup ${at(b.last_at)}.` : 'No backups yet.'}{' '}
            {b.next_at && `Next one due ${at(b.next_at)}.`}
          </p>
        )}
        <ErrorText error={now.error ?? backups.error} />
      </div>
      {b && b.items.length > 0 && (
        <ul
          aria-label="Backups"
          className="m-0 flex list-none flex-col rounded-xl border border-line p-0"
        >
          {b.items.slice(0, 8).map((x) => (
            <li
              key={x.name}
              className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 border-b border-line px-4 py-2.5 text-sm last:border-b-0"
            >
              <span className="min-w-[180px] text-ink">{at(x.created_at)}</span>
              <span className="flex-1 text-muted">{BACKUP_REASON[x.reason]}</span>
              <span className="text-faint">{mb(x.bytes)}</span>
            </li>
          ))}
        </ul>
      )}
      {(b || info.data) && (
        <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-[13px]">
          {b && (
            <>
              <dt className="text-muted">Backups folder</dt>
              <dd className={`m-0 break-all ${mono}`}>{b.dir}</dd>
            </>
          )}
          {info.data && (
            <>
              <dt className="text-muted">Log files</dt>
              <dd className={`m-0 break-all ${mono}`}>{info.data.log_dir}</dd>
            </>
          )}
        </dl>
      )}
      <p className="m-0 text-[13px] text-muted">
        To put a backup back, stop the studio and run{' '}
        <code className={mono}>pnpm --filter @studio/api restore</code> to list them, then add a
        backup’s name. Pictures and clips live in the blobs folder beside the database. A restored
        database still finds them, except the ones you cleaned up since that backup.
      </p>
    </section>
  );
}
