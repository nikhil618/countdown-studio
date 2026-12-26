import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';
import type { PromptInfo, PromptPurpose } from '@studio/shared';
import { api } from '../api';
import { lineDiff } from '../linediff';
import { useCurrent } from '../state';
import { ErrorText, btnLink, btnPrimary, btnQuiet, mono, select } from '../components/ui';
import { Spinner } from '../components/Spinner';

const lbl = 'flex min-w-0 flex-col gap-1 text-[13px] text-muted';

/** Debounces a value, for the live preview. */
function useDebounced<T>(value: T, ms = 400) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function PromptsScreen() {
  const { projectId } = useCurrent();
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const pid = project.data ? projectId : undefined;
  const list = useQuery({ queryKey: ['prompts', pid ?? ''], queryFn: () => api.prompts(pid) });
  const { job } = useSearch({ strict: false });
  const [purpose, setPurpose] = useState<PromptPurpose>(job ?? 'director');
  const info = list.data?.find((p) => p.purpose === purpose);

  return (
    <main className="mx-auto box-border flex w-full max-w-[1400px] flex-wrap gap-x-10 gap-y-6 px-6 pt-5 pb-12">
      <nav aria-label="Jobs" className="flex min-w-0 flex-[1_1_220px] flex-col gap-1">
        <h1 className="m-0 mb-1 text-2xl font-medium tracking-tight">Prompts</h1>
        <p className="m-0 mb-3 text-[13px] text-muted">
          The system prompt each model job starts from. Saving makes a new version; older ones stay.
        </p>
        <ErrorText error={list.error} />
        {list.isPending && <Spinner label="Loading prompts" />}
        {list.data?.map((p) => (
          <button
            key={p.purpose}
            type="button"
            aria-current={p.purpose === purpose ? 'page' : undefined}
            onClick={() => setPurpose(p.purpose)}
            className={`flex min-h-11 flex-col items-start rounded-lg px-3 py-2 text-left ${p.purpose === purpose ? 'bg-white/8 text-ink' : 'text-muted hover:bg-white/5 hover:text-ink'}`}
          >
            <span className="text-[15px]">{p.name}</span>
            <span className="text-[12px] text-faint">
              {p.active_version === 0 ? 'Built-in' : `v${p.active_version}`}
              {p.project_override ? ', this project only' : ''}
            </span>
            {p.builtin_change !== 'none' && (
              <span className="text-[12px] text-warn">Compare with the built-in</span>
            )}
          </button>
        ))}
      </nav>
      {info && (
        <Editor
          key={`${info.purpose}:${pid ?? ''}`}
          info={info}
          projectId={pid}
          projectName={project.data?.project.name}
          shots={project.data?.shots ?? []}
        />
      )}
    </main>
  );
}

function Editor({
  info,
  projectId,
  projectName,
  shots,
}: {
  info: PromptInfo;
  projectId?: string;
  projectName?: string;
  shots: { id: string; code: string; title: string }[];
}) {
  const qc = useQueryClient();
  const [text, setText] = useState(info.active_text);
  const [scope, setScope] = useState<'global' | 'project'>(
    info.project_override ? 'project' : 'global',
  );
  const [shotId, setShotId] = useState(shots[0]?.id ?? '');
  const area = useRef<HTMLTextAreaElement>(null);
  const dirty = text !== info.active_text;
  const forProject = scope === 'project' && projectId ? projectId : undefined;
  const nextVersion = Math.max(0, ...info.versions.map((v) => v.version)) + 1;
  const usesShot = info.variables.some((v) => v.name.startsWith('shot.'));

  const store = (p: PromptInfo) => {
    qc.setQueryData<PromptInfo[]>(['prompts', projectId ?? ''], (old) =>
      old?.map((o) => (o.purpose === p.purpose ? p : o)),
    );
    void qc.invalidateQueries({ queryKey: ['prompts'] });
  };
  const done = (p: PromptInfo) => {
    store(p);
    setText(p.active_text);
  };
  const save = useMutation({
    mutationFn: () => api.savePrompt(info.purpose, text, forProject),
    onSuccess: done,
  });
  const activate = useMutation({
    mutationFn: (v: number) => api.activatePrompt(info.purpose, v, forProject),
    onSuccess: done,
  });
  const reset = useMutation({
    mutationFn: () => api.resetPrompt(info.purpose, forProject),
    onSuccess: done,
  });

  const debounced = useDebounced(text);
  const preview = useQuery({
    queryKey: ['prompt-preview', info.purpose, debounced, projectId ?? '', shotId],
    queryFn: () =>
      api.previewPrompt(info.purpose, {
        text: debounced,
        project_id: projectId,
        shot_id: usesShot && shotId ? shotId : undefined,
      }),
    placeholderData: (prev) => prev,
  });

  const insert = (name: string) => {
    const el = area.current;
    const tag = `{{${name}}}`;
    if (!el) return setText((t) => t + tag);
    const { selectionStart: a, selectionEnd: b } = el;
    setText((t) => t.slice(0, a) + tag + t.slice(b));
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = a + tag.length;
    });
  };

  const history = useMemo(
    () => [
      ...info.versions.map((v) => ({
        version: v.version,
        label: `v${v.version}${v.scope === 'global' ? '' : `, ${projectName ?? 'one project'} only`}`,
        when: new Date(v.created_at).toLocaleString(),
        calls: v.calls,
      })),
      { version: 0, label: 'Built-in', when: 'Ships with the studio', calls: info.builtin_calls },
    ],
    [info, projectName],
  );

  return (
    <div className="flex min-w-0 flex-[999_1_720px] flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h2 className="m-0 text-xl font-medium">{info.name}</h2>
        <p className="m-0 text-sm text-muted">{info.when}</p>
      </header>

      {info.builtin_change !== 'none' && (
        <BehindBuiltin
          key={info.active_version}
          info={info}
          projectId={info.project_override ? projectId : undefined}
          onKept={store}
          onSwitched={done}
        />
      )}

      <div className="flex flex-wrap gap-x-8 gap-y-5">
        <section aria-label="Edit" className="flex min-w-0 flex-[1_1_420px] flex-col gap-3">
          <div className="flex flex-wrap items-end gap-4">
            <label className={`${lbl} w-60`}>
              Applies to
              <select
                className={select}
                value={scope}
                onChange={(e) => setScope(e.target.value as 'global' | 'project')}
              >
                <option value="global">Every project</option>
                <option value="project" disabled={!projectId}>
                  {projectName ? `Only ${projectName}` : 'Only this project (open one first)'}
                </option>
              </select>
            </label>
            <p className="m-0 pb-3 text-[13px] text-muted">
              Using {info.active_version === 0 ? 'the built-in' : `v${info.active_version}`}
              {info.project_override ? ' for this project' : ''}.
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] text-muted">Variables, click to insert</span>
            <div className="flex flex-wrap gap-1.5">
              {info.variables.map((v) => (
                <button
                  key={v.name}
                  type="button"
                  title={v.about}
                  onClick={() => insert(v.name)}
                  className={`min-h-8 rounded-full border border-line px-2.5 text-accent-soft hover:bg-white/5 ${mono}`}
                >
                  {`{{${v.name}}}`}
                </button>
              ))}
            </div>
          </div>
          <label className={lbl}>
            System prompt
            <textarea
              ref={area}
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
              rows={22}
              className={`w-full resize-y rounded-lg border border-[#75798c] bg-ground p-3 leading-relaxed text-ink ${mono}`}
            />
          </label>
          {preview.data?.unknown.length ? (
            <p role="alert" className="m-0 text-sm text-warn">
              Not a variable this job knows:{' '}
              {preview.data.unknown.map((u) => `{{${u}}}`).join(', ')}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={!dirty || save.isPending}
              onClick={() => save.mutate()}
            >
              Save as v{nextVersion}
            </button>
            <button
              type="button"
              className={btnQuiet}
              disabled={!dirty}
              onClick={() => setText(info.active_text)}
            >
              Discard
            </button>
            <button
              type="button"
              className={btnLink}
              disabled={reset.isPending || (info.active_version === 0 && !info.project_override)}
              onClick={() => reset.mutate()}
            >
              {forProject ? 'Use the every-project choice' : 'Reset to built-in'}
            </button>
            <ErrorText error={save.error ?? activate.error ?? reset.error} />
          </div>
        </section>

        <section aria-label="Preview" className="flex min-w-0 flex-[1_1_360px] flex-col gap-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h3 className="m-0 text-base font-medium">Preview</h3>
            {usesShot && (
              <label className={`${lbl} w-64`}>
                Fill it with
                <select
                  className={select}
                  value={shotId}
                  onChange={(e) => setShotId(e.target.value)}
                  disabled={!shots.length}
                >
                  {!shots.length && <option value="">No shots in the open project</option>}
                  {shots.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code}, {s.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div
            aria-live="polite"
            className={`max-h-[560px] overflow-auto rounded-lg border border-line bg-[#1e2032] p-3 leading-relaxed whitespace-pre-wrap text-muted ${mono}`}
          >
            {preview.data?.pieces.map((p, i) =>
              p.variable ? (
                <mark key={i} title={`{{${p.variable}}}`} className="rounded bg-accent/15 text-ink">
                  {p.text || `(${p.variable} is empty)`}
                </mark>
              ) : (
                <span key={i}>{p.text}</span>
              ),
            )}
          </div>
          <p className="m-0 text-[13px] text-faint">
            Highlighted text comes from the project{usesShot ? ' and the chosen shot' : ''}.
          </p>
        </section>
      </div>

      <section aria-labelledby="hist-h" className="flex flex-col gap-2 border-t border-line pt-5">
        <h3 id="hist-h" className="m-0 text-base font-medium">
          Versions
        </h3>
        <ul className="m-0 flex list-none flex-col p-0">
          {history.map((h) => {
            const using = h.version === info.active_version;
            return (
              <li
                key={h.version}
                className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 border-b border-white/8 py-1.5 text-sm"
              >
                <span className="w-56 text-ink">{h.label}</span>
                <span className="w-48 text-muted">{h.when}</span>
                <span className="w-28 text-muted">
                  {h.calls} {h.calls === 1 ? 'call' : 'calls'}
                </span>
                {using ? (
                  <span className="text-accent-soft">In use</span>
                ) : (
                  <button
                    type="button"
                    className={btnLink}
                    disabled={activate.isPending}
                    onClick={() => activate.mutate(h.version)}
                  >
                    Use this one
                  </button>
                )}
                <button
                  type="button"
                  className={btnLink}
                  onClick={() =>
                    setText(
                      h.version === 0
                        ? info.builtin
                        : info.versions.find((v) => v.version === h.version)!.text,
                    )
                  }
                >
                  Open in editor
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

/** Says that a custom prompt may lack what the built-in has gained, and shows the two together. */
function BehindBuiltin({
  info,
  projectId,
  onKept,
  onSwitched,
}: {
  info: PromptInfo;
  /** Set when the version in use is the project's own. */
  projectId?: string;
  onKept: (p: PromptInfo) => void;
  onSwitched: (p: PromptInfo) => void;
}) {
  const [open, setOpen] = useState(false);
  const mine = `v${info.active_version}`;
  const saved = info.versions.find((v) => v.version === info.active_version)?.created_at;
  const keep = useMutation({
    mutationFn: () => api.keepPrompt(info.purpose, projectId),
    onSuccess: onKept,
  });
  const use = useMutation({
    mutationFn: () => api.activatePrompt(info.purpose, 0, projectId),
    onSuccess: onSwitched,
  });
  const rows = useMemo(
    () => (open ? lineDiff(info.active_text, info.builtin) : []),
    [open, info.active_text, info.builtin],
  );
  const busy = keep.isPending || use.isPending;
  const cell = 'min-w-0 px-3 py-1 whitespace-pre-wrap [overflow-wrap:anywhere]';

  return (
    <section
      aria-label="Newer built-in"
      className="flex flex-col gap-3 rounded-lg border border-warn/50 bg-warn/5 p-4"
    >
      <p className="m-0 text-sm text-ink">
        {info.builtin_change === 'changed'
          ? `The built-in prompt has changed since you saved ${mine}, and ${mine} doesn’t have those changes.`
          : `You saved ${mine}${saved ? ` on ${new Date(saved).toLocaleDateString()}` : ''}, before the studio kept track of changes to the built-in. It may be missing newer rules.`}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={btnQuiet}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Hide the comparison' : 'Compare them'}
        </button>
        <button type="button" className={btnQuiet} disabled={busy} onClick={() => use.mutate()}>
          Use the built-in
        </button>
        <button type="button" className={btnLink} disabled={busy} onClick={() => keep.mutate()}>
          Keep {mine}
        </button>
        <ErrorText error={keep.error ?? use.error} />
      </div>
      {open && (
        <div className="max-h-[480px] overflow-auto rounded-lg border border-line bg-ground">
          <table className={`w-full table-fixed border-collapse text-left ${mono}`}>
            <thead className="sticky top-0 bg-ground text-muted">
              <tr>
                <th className="w-1/2 border-b border-line px-3 py-2 font-medium">Yours, {mine}</th>
                <th className="w-1/2 border-b border-l border-line px-3 py-2 font-medium">
                  Built-in now
                </th>
              </tr>
            </thead>
            <tbody className="align-top leading-relaxed">
              {rows.map((r, i) => (
                <tr key={i} className={r.same ? 'text-faint' : 'text-ink'}>
                  <td className={`${cell} ${!r.same && r.mine ? 'bg-warn/10' : ''}`}>
                    {r.mine || '\u00a0'}
                  </td>
                  <td
                    className={`${cell} border-l border-line ${!r.same && r.theirs ? 'bg-accent/15' : ''}`}
                  >
                    {r.theirs || '\u00a0'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
