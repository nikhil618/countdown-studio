import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  LLM_MODELS,
  LlmEffort,
  WorkflowPurpose,
  type LlmSettingsView,
  type Pod,
  type PodAuth,
  type WorkflowFamily,
} from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import {
  ErrorText,
  PURPOSE_LABEL,
  btnLink,
  btnPrimary,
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
          ['#defaults', 'Workflow defaults'],
          ['#pods', 'Pods'],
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
        <Defaults />
        <Pods />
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
  const s = q.data;
  const [keyEnv, setKeyEnv] = useState<string | null>(null);
  const put = (patch: Partial<Omit<LlmSettingsView, 'key_set'>>) => {
    test.reset();
    save.mutate(patch);
  };
  const models = (cur: string) =>
    LLM_MODELS.some((m) => m.id === cur) ? LLM_MODELS : [...LLM_MODELS, { id: cur, label: cur }];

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
              <select className={select} value={s.provider} disabled>
                <option value="anthropic">Anthropic</option>
              </select>
            </label>
            <label className={lbl}>
              Model
              <select
                className={select}
                value={s.model}
                onChange={(e) => put({ model: e.target.value })}
              >
                {models(s.model).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={lbl}>
              Model for small jobs
              <select
                className={select}
                value={s.small_model}
                onChange={(e) => put({ small_model: e.target.value })}
              >
                <option value="same">Same as above</option>
                {LLM_MODELS.map((m) => (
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
                placeholder="Empty uses ant auth login"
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
              ? 'No key name: the sign-in from ant auth login on this computer is used.'
              : s.key_set
                ? `${s.key_env} is set in .env.`
                : `${s.key_env} is not set in .env yet. Add it and restart, or clear the name to use ant auth login.`}{' '}
            If a request is declined by the model, it is retried once on a fallback model.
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
        </>
      )}
    </section>
  );
}

function familyOptions(families: WorkflowFamily[], purpose: WorkflowPurpose) {
  return families
    .filter((f) => f.purpose === purpose)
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
                    {PURPOSE_LABEL[p]}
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

const STATE: Record<Pod['state'], [string, boolean]> = {
  unknown: ['Added, checking soon', false],
  ready: ['Working', false],
  offline: ['Not answering', true],
  auth_failed: ['Password refused', true],
  no_password: ['Password not in .env', true],
};

function podMeta(p: Pod): string {
  if (p.state === 'offline')
    return `${p.last_error ?? 'No answer.'} Start it again in RunPod, then it rejoins by itself.`;
  if (p.state === 'auth_failed')
    return `The pod refused the password in ${p.password_env}. Check the value in .env, then restart the studio.`;
  if (p.state === 'no_password')
    return `${p.password_env} is not set in .env yet. Add it, then restart the studio.`;
  const parts = [p.gpu ? `${p.gpu}.` : undefined];
  if (p.checks) {
    const bad = p.checks.filter((c) => c.missing_nodes.length || c.missing_models.length);
    parts.push(
      bad.length
        ? `Missing pieces for ${bad.map((c) => c.name).join(', ')}. See Workflows.`
        : 'Has every node and model the workflows need.',
    );
  }
  if (p.active_jobs) parts.push(`${p.active_jobs} job${p.active_jobs === 1 ? '' : 's'} running.`);
  return parts.filter(Boolean).join(' ') || 'Not checked yet.';
}

function Pods() {
  const qc = useQueryClient();
  const pods = useQuery({ queryKey: ['pods'], queryFn: api.pods, refetchInterval: 10_000 });
  const [news, setNews] = useState<string>();
  const list = pods.data ?? [];
  const nextN = list.length + 1;
  const blank = {
    url: '',
    env: '',
    auth: 'basic' as PodAuth,
    username: '',
    many: 1,
    rate: '',
  };
  const [form, setForm] = useState(blank);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['pods'] });
    void qc.invalidateQueries({ queryKey: ['health'] });
  };
  const add = useMutation({
    mutationFn: () =>
      api.createPod({
        name: `Pod ${nextN}`,
        url: form.url.trim(),
        auth: form.auth,
        username: form.username.trim(),
        password_env: form.auth === 'none' ? '' : form.env.trim() || `POD_${nextN}_PASSWORD`,
        max_concurrent: form.many,
        hourly_rate: form.rate ? Number(form.rate) : null,
      }),
    onSuccess: (p) => {
      setNews(`${p.name} was added. Checking that it answers.`);
      setForm(blank);
      refresh();
      setTimeout(refresh, 3000);
    },
  });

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
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (form.url.trim()) add.mutate();
        }}
        className="flex flex-col gap-3 rounded-[10px] bg-[#1b1d2c] px-5 py-4.5"
      >
        <h3 className="m-0 text-[15px] font-medium">Add a pod</h3>
        <label className={lbl}>
          ComfyUI address
          <input
            type="url"
            className={input}
            value={form.url}
            onChange={(e) => setForm({ ...form, url: e.target.value })}
            placeholder="https://[pod id]-8188.proxy.runpod.net"
          />
        </label>
        <div className="flex flex-wrap gap-3">
          <label className={`${lbl} flex-[1_1_160px]`}>
            Sign-in
            <select
              className={select}
              value={form.auth}
              onChange={(e) => setForm({ ...form, auth: e.target.value as PodAuth })}
            >
              <option value="basic">User name and password</option>
              <option value="bearer">Token</option>
              <option value="none">None</option>
            </select>
          </label>
          {form.auth === 'basic' && (
            <label className={`${lbl} flex-[1_1_140px]`}>
              User name
              <input
                className={input}
                value={form.username}
                onChange={(e) => setForm({ ...form, username: e.target.value })}
              />
            </label>
          )}
          {form.auth !== 'none' && (
            <label className={`${lbl} flex-[3_1_200px]`}>
              {form.auth === 'bearer' ? 'Token name in .env' : 'Password name in .env'}
              <input
                className={`${input} ${mono}`}
                value={form.env}
                placeholder={`POD_${nextN}_PASSWORD`}
                onChange={(e) =>
                  setForm({
                    ...form,
                    env: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'),
                  })
                }
              />
            </label>
          )}
        </div>
        <div className="flex flex-wrap gap-3">
          <label className={`${lbl} flex-[1_1_100px]`}>
            Shots at once
            <input
              type="number"
              min={1}
              max={16}
              className={input}
              value={form.many}
              onChange={(e) => setForm({ ...form, many: Math.max(1, Number(e.target.value) || 1) })}
            />
          </label>
          <label className={`${lbl} flex-[1_1_120px]`}>
            Dollars an hour
            <input
              type="number"
              min={0}
              step={0.01}
              className={input}
              value={form.rate}
              placeholder="Optional"
              onChange={(e) => setForm({ ...form, rate: e.target.value })}
            />
          </label>
        </div>
        <ErrorText error={add.error} />
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
          <button
            type="submit"
            className={btnPrimary}
            disabled={
              !form.url.trim() || (form.auth === 'basic' && !form.username.trim()) || add.isPending
            }
          >
            Add pod
          </button>
          <span className="flex-[1_1_200px] text-[13px] text-muted">
            Type the name only. The password stays in your .env file. With a rate set, Render shows
            dollars next to GPU time.
          </span>
        </div>
      </form>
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
    </article>
  );
}
