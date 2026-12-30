import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AssetKind, FrameShape, type ProjectPattern } from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import { LookPresets } from '../components/LookPresets';
import { PatternPicker } from '../components/PatternPicker';
import {
  Chip,
  ErrorText,
  KIND_LABEL,
  MusicIcon,
  VoiceIcon,
  btnPrimary,
  btnQuiet,
  field,
  label,
} from '../components/ui';
import { Pic } from '../components/Pic';
import { Spinner } from '../components/Spinner';

export function NewProjectScreen() {
  const qc = useQueryClient();
  const { projectId, setProject } = useCurrent();
  const [name, setName] = useState('');
  const [story, setStory] = useState('');
  const [direction, setDirection] = useState('');
  const [shape, setShape] = useState<FrameShape>('16:9');
  const [pattern, setPattern] = useState<ProjectPattern>('cuts');
  const [kind, setKind] = useState<AssetKind | undefined>();
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const library = useQuery({ queryKey: ['library', {}], queryFn: () => api.library() });
  const current = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const create = useMutation({
    mutationFn: () =>
      api.createProject({
        ...{ name, story, direction, pattern },
        frame_shape: shape,
        asset_ids: [...picked],
      }),
    onSuccess: (d) => {
      setProject(d.project.id);
      void qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  const assets = (library.data ?? []).filter((a) => !kind || a.kind === kind);
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  // The one box for everything on show: all of the library, or all of one kind.
  const shown = assets.filter((a) => picked.has(a.id)).length;
  const allShown = assets.length > 0 && shown === assets.length;
  const toggleAll = () =>
    setPicked((s) => {
      const n = new Set(s);
      for (const a of assets) {
        if (allShown) n.delete(a.id);
        else n.add(a.id);
      }
      return n;
    });
  const made = create.data;

  return (
    <main className="mx-auto flex w-full max-w-[1560px] flex-wrap gap-10 px-6 py-10">
      <div className="flex min-w-0 flex-[999_1_600px] flex-col gap-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="m-0 text-2xl font-semibold">New project</h1>
          <Link to="/projects/import" className={btnQuiet}>
            Import a project
          </Link>
        </div>

        <section aria-label="Story" className="flex flex-col gap-5">
          <label className={label}>
            Name
            <input
              className={`${field} max-w-[520px] text-[17px]`}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className={label}>
            Story. Paste a screenplay, or just describe the idea.
            <textarea
              className={`${field} min-h-56`}
              value={story}
              onChange={(e) => setStory(e.target.value)}
            />
          </label>
          <PatternPicker value={pattern} onChange={setPattern} />
        </section>

        <section aria-label="Direction" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="m-0 text-[15px] font-semibold">Direction</h2>
            {current.data && current.data.project.direction && (
              <button
                type="button"
                className={btnQuiet}
                onClick={() => setDirection(current.data.project.direction)}
              >
                Copy from {current.data.project.name}
              </button>
            )}
          </div>
          <p className="m-0 text-[13px] text-muted">
            Pick a look to start from, then change the words below as you like.
          </p>
          <LookPresets value={direction} onChange={setDirection} />
          <label className={label}>
            How every shot should look and feel
            <textarea
              className={`${field} min-h-32`}
              value={direction}
              onChange={(e) => setDirection(e.target.value)}
            />
          </label>
          <div aria-label="Frame shape" role="group" className="flex flex-wrap gap-2">
            {FrameShape.options.map((s) => (
              <Chip key={s} on={shape === s} onClick={() => setShape(s)}>
                {s}
              </Chip>
            ))}
          </div>
        </section>

        <section aria-label="From your library" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-baseline gap-3">
              <h2 className="m-0 text-[15px] font-semibold">Bring in from your library</h2>
              <span className="text-[13px] text-muted">{picked.size} picked</span>
            </div>
            <div aria-label="Show" role="group" className="flex flex-wrap gap-2">
              <Chip on={!kind} onClick={() => setKind(undefined)}>
                All
              </Chip>
              {AssetKind.options.map((k) => (
                <Chip key={k} on={kind === k} onClick={() => setKind(k)}>
                  {KIND_LABEL[k]}
                </Chip>
              ))}
            </div>
          </div>
          {assets.length > 0 && (
            <label className="flex min-h-11 cursor-pointer items-center gap-2 self-start text-sm font-medium">
              <input
                type="checkbox"
                className="size-[18px] flex-none accent-accent"
                checked={allShown}
                ref={(el) => {
                  if (el) el.indeterminate = shown > 0 && !allShown;
                }}
                onChange={toggleAll}
              />
              {kind
                ? `Bring in all ${KIND_LABEL[kind].toLowerCase()} (${assets.length})`
                : `Bring in everything (${assets.length})`}
            </label>
          )}
          {library.isPending ? (
            <Spinner label="Loading the library" />
          ) : assets.length === 0 ? (
            <p className="m-0 text-sm text-muted">
              Nothing here yet. <Link to="/library">Import files into the library</Link>.
            </p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(156px,100%),1fr))] gap-3">
              {assets.map((a) => (
                <label key={a.id} className="flex cursor-pointer flex-col gap-2 text-sm">
                  <span className="flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-surface">
                    {a.kind === 'voice' ? (
                      <VoiceIcon />
                    ) : a.kind === 'music' ? (
                      <MusicIcon />
                    ) : (
                      <Pic src={a.latest.url} alt="" className="h-full w-full object-cover" />
                    )}
                  </span>
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      className="size-[18px] flex-none accent-accent"
                      checked={picked.has(a.id)}
                      onChange={() => toggle(a.id)}
                    />
                    {a.name}
                  </span>
                </label>
              ))}
            </div>
          )}
        </section>
      </div>

      <aside
        aria-label="Summary"
        className="flex flex-[1_1_360px] flex-col gap-4 self-start rounded-xl border border-line p-6"
      >
        <h2 className="m-0 text-xl font-semibold">What you’ll start with</h2>
        <p className="m-0 text-[15px] text-muted">
          {picked.size === 0
            ? 'No references yet.'
            : `${picked.size} reference${picked.size === 1 ? '' : 's'} from your library.`}{' '}
          Once the Director is connected, it reads your story here and lists the cast, places and
          voices it needs.
        </p>
        <p className="m-0 text-[13px] text-muted">
          References stay in the library. If you change one there, this project keeps the version it
          started with until you switch.
        </p>
        {made ? (
          <div className="flex flex-col gap-3">
            <p className="m-0 text-[15px]">{made.project.name} is ready.</p>
            <Link to="/direct" className={btnPrimary}>
              Start directing
            </Link>
          </div>
        ) : (
          <>
            <button
              type="button"
              className={btnPrimary}
              disabled={!name.trim() || create.isPending}
              onClick={() => create.mutate()}
            >
              Create project
            </button>
            {!name.trim() && (
              <p className="m-0 text-[13px] text-muted">Give it a name to create it.</p>
            )}
          </>
        )}
        <ErrorText error={create.error} />
      </aside>
    </main>
  );
}
