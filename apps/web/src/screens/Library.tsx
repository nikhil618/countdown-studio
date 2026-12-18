import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AssetKind, type Asset } from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import {
  Chip,
  ErrorText,
  KIND_LABEL,
  KIND_ONE,
  VoiceIcon,
  btnPrimary,
  btnQuiet,
  field,
  label,
} from '../components/ui';

function usedLine(a: Asset) {
  const n = a.used_by.length;
  return n === 0 ? 'Not in any shot' : `In ${n} shot${n === 1 ? '' : 's'}`;
}

export function LibraryScreen() {
  const qc = useQueryClient();
  const { projectId } = useCurrent();
  const [kind, setKind] = useState<AssetKind | undefined>();
  const [onlyHere, setOnlyHere] = useState(false);
  const [importKind, setImportKind] = useState<AssetKind>('character');
  const [selected, setSelected] = useState<{ kind: AssetKind; id: string } | undefined>();
  const [news, setNews] = useState<string>();

  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const all = useQuery({ queryKey: ['library', {}], queryFn: () => api.library() });
  const here = new Set(project.data?.assets.map((a) => a.asset_id));
  const assets = (all.data ?? []).filter(
    (a) => (!kind || a.kind === kind) && (!onlyHere || here.has(a.id)),
  );
  const counts = (k?: AssetKind) => (all.data ?? []).filter((a) => !k || a.kind === k).length;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['library'] });
    void qc.invalidateQueries({ queryKey: ['asset'] });
    void qc.invalidateQueries({ queryKey: ['project'] });
  };

  const bring = useMutation({
    mutationFn: async (files: File[]) => {
      const results = [];
      for (const f of files) {
        const k: AssetKind = f.type.startsWith('audio/')
          ? 'voice'
          : importKind === 'voice'
            ? 'character'
            : importKind;
        results.push(await api.importAsset({ kind: k, project_id: projectId }, f));
      }
      return results;
    },
    onSuccess: (rs) => {
      const fresh = rs.filter((r) => !r.deduplicated).length;
      const same = rs.length - fresh;
      setNews(
        [
          fresh && `Added ${fresh} file${fresh === 1 ? '' : 's'}`,
          same && `${same} already in the library`,
        ]
          .filter(Boolean)
          .join('. ') + (project.data ? ` Brought into ${project.data.project.name}.` : '.'),
      );
      const last = rs.at(-1);
      if (last) setSelected({ kind: last.asset.kind, id: last.asset.id });
      refresh();
    },
  });

  // Until the person picks one, show the first.
  const shown = selected ?? (assets[0] && { kind: assets[0].kind, id: assets[0].id });

  return (
    <main className="mx-auto flex w-full max-w-[1560px] flex-1 flex-wrap gap-8 px-6 py-8">
      <section aria-label="References" className="flex min-w-0 flex-[999_1_600px] flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-baseline gap-3">
            <h1 className="m-0 text-2xl font-semibold">Library</h1>
            <span className="text-[13px] text-muted">Shared by every project.</span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-[13px] whitespace-nowrap text-muted">
              Import as
              <select
                className={`${field} w-auto py-1`}
                value={importKind}
                onChange={(e) => setImportKind(e.target.value as AssetKind)}
              >
                {AssetKind.options
                  .filter((k) => k !== 'voice')
                  .map((k) => (
                    <option key={k} value={k}>
                      {KIND_ONE[k]}
                    </option>
                  ))}
              </select>
            </label>
            <label className={`${btnQuiet} cursor-pointer`}>
              Import files
              <input
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,image/gif,audio/*"
                className="sr-only"
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])];
                  e.target.value = '';
                  if (files.length) bring.mutate(files);
                }}
              />
            </label>
            <Link to="/library/build" className={btnPrimary}>
              Build something new
            </Link>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div aria-label="Show" role="group" className="flex flex-wrap gap-2">
            <Chip on={!kind} onClick={() => setKind(undefined)}>
              All <span className="text-muted">{counts()}</span>
            </Chip>
            {AssetKind.options.map((k) => (
              <Chip key={k} on={kind === k} onClick={() => setKind(k)}>
                {KIND_LABEL[k]} <span className="text-muted">{counts(k)}</span>
              </Chip>
            ))}
          </div>
          {project.data && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-[18px] accent-accent"
                checked={onlyHere}
                onChange={(e) => setOnlyHere(e.target.checked)}
              />
              Only what {project.data.project.name} uses
            </label>
          )}
        </div>

        {bring.isPending && <p className="m-0 text-sm text-muted">Importing…</p>}
        {news && <p className="m-0 text-sm">{news}</p>}
        <ErrorText error={bring.error ?? all.error} />

        {assets.length === 0 && !all.isLoading ? (
          <p className="m-0 text-muted">
            Nothing here yet. Import images or voice clips to start your library.
          </p>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(220px,100%),1fr))] gap-4">
            {assets.map((a) => (
              <button
                key={a.id}
                type="button"
                aria-pressed={shown?.id === a.id}
                onClick={() => setSelected({ kind: a.kind, id: a.id })}
                className={`flex flex-col gap-3 rounded-xl border p-3 text-left ${shown?.id === a.id ? 'border-accent' : 'border-transparent hover:border-line'}`}
              >
                <span className="flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-lg bg-surface">
                  {a.kind === 'voice' ? (
                    <VoiceIcon />
                  ) : (
                    <img src={a.latest.url} alt="" className="h-full w-full object-cover" />
                  )}
                </span>
                <span className="text-[15px] text-ink">
                  {a.name}
                  <br />
                  <span className="text-[13px] text-muted">{usedLine(a)}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {shown && (
        <AssetPanel
          key={shown.id}
          kind={shown.kind}
          id={shown.id}
          projectId={project.data?.project.id}
          projectName={project.data?.project.name}
          pinned={project.data?.assets.find((p) => p.asset_id === shown.id)?.version}
          onChanged={refresh}
          onRemoved={() => {
            setSelected(undefined);
            refresh();
          }}
        />
      )}
    </main>
  );
}

function AssetPanel(props: {
  kind: AssetKind;
  id: string;
  projectId?: string;
  projectName?: string;
  pinned?: number;
  onChanged: () => void;
  onRemoved: () => void;
}) {
  const { kind, id, projectId, projectName, pinned, onChanged } = props;
  const asset = useQuery({ queryKey: ['asset', id], queryFn: () => api.asset(kind, id) });
  const [words, setWords] = useState<string>();
  const [name, setName] = useState<string>();
  const a = asset.data;

  const save = useMutation({
    mutationFn: (body: { name?: string; exact_words?: string }) => api.patchAsset(kind, id, body),
    onSuccess: onChanged,
  });
  const replace = useMutation({
    mutationFn: (f: File) => api.replaceAsset(kind, id, f),
    onSuccess: onChanged,
  });
  const pin = useMutation({
    mutationFn: (on: boolean) =>
      on ? api.pinAsset(projectId!, id) : api.unpinAsset(projectId!, id),
    onSuccess: onChanged,
  });
  const remove = useMutation({
    mutationFn: () => api.deleteAsset(kind, id),
    onSuccess: props.onRemoved,
  });

  if (!a)
    return (
      <aside className="flex-[1_1_360px]">
        <ErrorText error={asset.error} />
      </aside>
    );
  const locked = a.used_by.length > 0;

  return (
    <aside
      aria-label="Selected reference"
      className="flex flex-[1_1_360px] flex-col gap-5 self-start rounded-xl border border-line p-6"
    >
      {a.kind === 'voice' ? (
        <div className="flex flex-col items-center gap-3 rounded-lg bg-surface p-6">
          <VoiceIcon />
          <audio controls src={a.latest.url} className="w-full" />
        </div>
      ) : (
        <img src={a.latest.url} alt={a.name} className="w-full rounded-lg" />
      )}
      <div className="flex flex-col gap-1">
        <input
          aria-label="Name"
          className="rounded-md border border-transparent bg-transparent px-1 text-xl font-semibold text-ink hover:border-line focus:border-line"
          value={name ?? a.name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() =>
            name !== undefined && name.trim() && name !== a.name && save.mutate({ name })
          }
        />
        <span className="px-1 text-[13px] text-muted">
          {KIND_ONE[a.kind]}, version {a.current_version}
        </span>
      </div>

      {projectId && (
        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-3 text-[15px]">
            <input
              type="checkbox"
              className="size-[18px] flex-none accent-accent"
              checked={pinned !== undefined}
              disabled={pin.isPending}
              onChange={(e) => pin.mutate(e.target.checked)}
            />
            In {projectName}
          </label>
          {pinned !== undefined && pinned !== a.current_version && (
            <p className="m-0 flex flex-wrap items-center gap-3 text-[13px] text-muted">
              {projectName} uses version {pinned}.
              <button
                type="button"
                className="text-accent underline"
                onClick={() => pin.mutate(true)}
              >
                Switch to version {a.current_version}
              </button>
            </p>
          )}
        </div>
      )}

      <label className={label}>
        Exact words used in every prompt
        <textarea
          className={`${field} min-h-24`}
          value={words ?? a.exact_words}
          placeholder={
            a.kind === 'voice'
              ? 'For example: a calm, low voice that counts slowly'
              : 'For example: a heavy steel trunk with dented corners'
          }
          onChange={(e) => setWords(e.target.value)}
          onBlur={() =>
            words !== undefined && words !== a.exact_words && save.mutate({ exact_words: words })
          }
        />
      </label>

      <div className="flex flex-col gap-3">
        <h3 className="m-0 text-[15px] font-semibold">
          {locked
            ? `Used in ${a.used_by.length} shot${a.used_by.length === 1 ? '' : 's'}`
            : 'Not used in any shot yet'}
        </h3>
        {locked && (
          <div className="grid grid-cols-4 gap-2">
            {a.used_by.map((u) => (
              <span
                key={u.shot_id}
                title={u.project_name}
                className="rounded-md border border-line px-2 py-1 text-center text-xs"
              >
                {u.shot_code}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <label className={`${btnQuiet} cursor-pointer`}>
          Replace file
          <input
            type="file"
            className="sr-only"
            accept={a.kind === 'voice' ? 'audio/*' : 'image/png,image/jpeg,image/webp,image/gif'}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) replace.mutate(f);
            }}
          />
        </label>
        <button
          type="button"
          className={btnQuiet}
          disabled={locked || remove.isPending}
          onClick={() => remove.mutate()}
        >
          Remove
        </button>
        {locked && (
          <span className="flex-[1_1_140px] text-[13px] text-muted">
            Shots still use it, so it can’t be removed.
          </span>
        )}
      </div>
      {a.versions.length > 1 && (
        <p className="m-0 text-[13px] text-muted">
          {a.versions.length} versions kept. Projects keep the version they started with until you
          switch.
        </p>
      )}
      <ErrorText error={save.error ?? replace.error ?? pin.error ?? remove.error} />
    </aside>
  );
}
