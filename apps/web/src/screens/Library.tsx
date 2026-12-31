import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  AssetKind,
  type Asset,
  type AssetUse,
  type CombineTagResult,
  type StoryboardSummary,
} from '@studio/shared';
import type { z } from 'zod';
import { api } from '../api';
import { useCurrent } from '../state';
import { Modal } from '../components/ProjectDialogs';
import { MakeMusicDialog } from '../components/MakeMusic';
import {
  Chip,
  ErrorText,
  KIND_LABEL,
  KIND_ONE,
  MusicIcon,
  VoiceIcon,
  btnLink,
  btnPrimary,
  btnQuiet,
  field,
  label,
} from '../components/ui';
import { Pic } from '../components/Pic';
import { Spinner } from '../components/Spinner';
import { CharacterVoice } from '../components/CharacterVoice';
import { AddViewDialog } from '../components/AddView';
import { EditAssetDialog, Versions } from '../components/EditAsset';
import { WordsCheck, wordsPicture } from '../components/WordsCheck';
import { useExperimental } from '../components/experimental';
import { BoardCover, boardState, inWork } from '../components/Storyboard';

const isAudio = (k: AssetKind) => k === 'voice' || k === 'music';

const TAG_HELP =
  'Give pictures of one character the same tag, like front, side and face shots, then combine them into one character.';
const BOARDS_HELP =
  'Each shot’s storyboard. Open one to carry on its chat, draw its panels and merge them.';

function usedLine(a: Asset) {
  const n = a.used_by.filter((u) => !u.archived).length;
  if (!n && a.used_by.length) return 'Only in archived projects';
  return n === 0 ? 'Not in any shot' : `In ${n} shot${n === 1 ? '' : 's'}`;
}

const projectNames = (uses: AssetUse[]) => [...new Set(uses.map((u) => u.project_name))].join(', ');

export function LibraryScreen() {
  const qc = useQueryClient();
  const { projectId } = useCurrent();
  const [kind, setKind] = useState<AssetKind | undefined>();
  const [onlyHere, setOnlyHere] = useState(false);
  const [importKind, setImportKind] = useState<AssetKind>('character');
  const [selected, setSelected] = useState<{ kind: AssetKind; id: string } | undefined>();
  const [news, setNews] = useState<string>();
  const [importTag, setImportTag] = useState('');
  const [tag, setTag] = useState<string | undefined>();
  const [makingMusic, setMakingMusic] = useState(false);
  const experimental = useExperimental();
  const navigate = useNavigate();
  // In the address, so the way back from a storyboard lands on the list it came from.
  const onBoards = useSearch({ strict: false }).show === 'storyboards';
  const showKind = (k: AssetKind | undefined, boards = false) => {
    setKind(k);
    if (boards !== onBoards)
      void navigate({ to: '/library', search: boards ? { show: 'storyboards' } : {} });
  };
  const boards = useQuery({
    queryKey: ['library', 'storyboards'],
    queryFn: api.allStoryboards,
    refetchInterval: (q) =>
      onBoards && q.state.data?.some((s) => s.storyboard?.panels.some(inWork)) ? 5000 : false,
  });
  const tags = useQuery({ queryKey: ['library', 'tags'], queryFn: api.tags });

  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const all = useQuery({ queryKey: ['library', {}], queryFn: () => api.library() });
  const here = new Set(project.data?.assets.map((a) => a.asset_id));
  const assets = (all.data ?? []).filter(
    (a) =>
      (!kind || a.kind === kind) && (!onlyHere || here.has(a.id)) && (!tag || a.tags.includes(tag)),
  );
  const tagged = tag
    ? (all.data ?? []).filter((a) => !isAudio(a.kind) && a.tags.includes(tag))
    : [];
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
          ? importKind === 'music'
            ? 'music'
            : 'voice'
          : isAudio(importKind)
            ? 'character'
            : importKind;
        results.push(
          await api.importAsset(
            { kind: k, project_id: projectId, tags: importTag.trim() || undefined },
            f,
          ),
        );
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
      // Show the batch together, ready to combine.
      const t = importTag.trim().toLowerCase();
      if (t) {
        setTag(t);
        showKind(undefined);
      }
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
            <label className="flex items-center gap-2 text-[13px] whitespace-nowrap text-muted">
              Tag
              <input
                className={`${field} w-32 py-1`}
                value={importTag}
                placeholder="e.g. kai"
                aria-describedby="tag-help"
                onChange={(e) => setImportTag(e.target.value)}
              />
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
            <button type="button" className={btnQuiet} onClick={() => setMakingMusic(true)}>
              Make music
            </button>
            <Link to="/library/build" className={btnPrimary}>
              Build something new
            </Link>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div aria-label="Show" role="group" className="flex flex-wrap gap-2">
            <Chip on={!kind && !onBoards} onClick={() => showKind(undefined)}>
              All <span className="text-muted">{counts()}</span>
            </Chip>
            {AssetKind.options.map((k) => (
              <Chip key={k} on={kind === k && !onBoards} onClick={() => showKind(k)}>
                {KIND_LABEL[k]} <span className="text-muted">{counts(k)}</span>
              </Chip>
            ))}
            {(experimental || onBoards) && (
              <Chip on={onBoards} onClick={() => showKind(undefined, true)}>
                Storyboards <span className="text-muted">{boards.data?.length ?? 0}</span>
              </Chip>
            )}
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

        <p id="tag-help" className="m-0 -mt-2 text-[13px] text-muted">
          {onBoards ? BOARDS_HELP : TAG_HELP}
        </p>

        {!onBoards && (tags.data?.length ?? 0) > 0 && (
          <div aria-label="Tags" role="group" className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-muted">Tags</span>
            {tags.data!.map((t) => (
              <Chip
                key={t.tag}
                on={tag === t.tag}
                onClick={() => setTag(tag === t.tag ? undefined : t.tag)}
              >
                #{t.tag} <span className="text-muted">{t.count}</span>
              </Chip>
            ))}
          </div>
        )}

        {!onBoards && tag && tagged.length > 0 && (
          <CombineBar
            key={tag}
            tag={tag}
            pictures={tagged}
            projectId={project.data?.project.id}
            projectName={project.data?.project.name}
            onDone={(r) => {
              setTag(undefined);
              setSelected({ kind: r.asset.kind, id: r.asset.id });
              setNews(
                `Combined ${r.combined} pictures into ${r.asset.name}.` +
                  (r.removed
                    ? ` Removed ${r.removed} separate import${r.removed === 1 ? '' : 's'}.`
                    : '') +
                  (r.kept.length ? ` Kept ${r.kept.join(', ')}, which shots still use.` : ''),
              );
              refresh();
            }}
          />
        )}

        {makingMusic && (
          <MakeMusicDialog
            projectId={project.data?.project.id}
            projectName={project.data?.project.name}
            onClose={() => setMakingMusic(false)}
            onQueued={(n) => {
              setMakingMusic(false);
              showKind('music');
              setNews(
                `Queued ${n} track${n === 1 ? '' : 's'}. ${n === 1 ? 'It lands' : 'They land'} here when a pod finishes; follow along on Render, Queue.`,
              );
            }}
          />
        )}
        {bring.isPending && <p className="m-0 text-sm text-muted">Importing…</p>}
        {news && <p className="m-0 text-sm">{news}</p>}
        <ErrorText error={bring.error ?? all.error} />

        {onBoards ? (
          boards.error ? (
            <ErrorText error={boards.error} />
          ) : boards.isPending ? (
            <Spinner label="Loading the storyboards" />
          ) : (
            <Storyboards
              list={boards.data.filter(
                (s) => !onlyHere || s.project_id === project.data?.project.id,
              )}
            />
          )
        ) : all.isPending ? (
          <Spinner label="Loading the library" />
        ) : assets.length === 0 ? (
          <p className="m-0 text-muted">
            {kind === 'music'
              ? 'No music yet. Make some, or import a track as Music.'
              : 'Nothing here yet. Import images or voice clips to start your library.'}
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
                  ) : a.kind === 'music' ? (
                    <MusicIcon />
                  ) : (
                    <Pic
                      src={a.latest.url}
                      alt=""
                      /* A sheet is wide: cropped, it would lose the face and the sides. */
                      className={`h-full w-full ${a.latest.cover ? 'object-contain' : 'object-cover'}`}
                    />
                  )}
                </span>
                <span className="text-[15px] text-ink">
                  {a.name}
                  <br />
                  <span className="text-[13px] text-muted">
                    {usedLine(a)}
                    {a.latest.views.length > 0 && `, ${a.latest.views.length + 1} pictures`}
                  </span>
                  {a.tags.length > 0 && (
                    <>
                      <br />
                      <span className="text-[12px] text-accent">
                        {a.tags.map((t) => `#${t}`).join(' ')}
                      </span>
                    </>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {shown && !onBoards && (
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

/** One card per shot with a storyboard; its page has its chat, its panels and the merge. */
function Storyboards({ list }: { list: StoryboardSummary[] }) {
  if (!list.length)
    return (
      <p className="m-0 text-muted">
        No storyboards yet. Open a shot on Direct and press Make a storyboard first.
      </p>
    );
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-4">
      {list.map((s) => (
        <Link
          key={s.shot_id}
          to="/library/storyboards/$shotId"
          params={{ shotId: s.shot_id }}
          className="flex flex-col gap-3 rounded-xl border border-transparent p-3 text-left no-underline hover:border-line"
        >
          <span className="block aspect-video w-full overflow-hidden rounded-lg bg-surface">
            {s.storyboard && <BoardCover b={s.storyboard} alt="" />}
          </span>
          <span className="text-[15px] text-ink">
            {s.shot_code}, {s.shot_title}
            <br />
            <span className="text-[13px] text-muted">
              {s.storyboard ? boardState(s.storyboard, s.in_use) : 'Only talk so far'}
              {s.versions > 1 && `, ${s.versions} versions`}
              <br />
              {s.project_name}
            </span>
          </span>
        </Link>
      ))}
    </div>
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
  // The build chats that made it, newest first.
  const made = useQuery({
    queryKey: ['builds-for', id],
    queryFn: () => api.builds(undefined, id),
    enabled: kind === 'character' || kind === 'prop' || kind === 'scene',
  });
  const [words, setWords] = useState<string>();
  const [name, setName] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(false);
  const a = asset.data;

  const save = useMutation({
    mutationFn: (body: { name?: string; exact_words?: string; tags?: string[] }) =>
      api.patchAsset(kind, id, body),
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
        {asset.error ? <ErrorText error={asset.error} /> : <Spinner label="Loading" />}
      </aside>
    );
  const unfinished = (made.data ?? []).filter((b) => b.view_name !== null && !b.saved_asset_id);
  const live = a.used_by.filter((u) => !u.archived);
  const locked = live.length > 0;
  const changed = () => {
    setWords(undefined);
    onChanged();
  };

  return (
    <aside
      aria-label="Selected reference"
      className="flex flex-[1_1_360px] flex-col gap-5 self-start rounded-xl border border-line p-6"
    >
      {isAudio(a.kind) ? (
        <div className="flex flex-col items-center gap-3 rounded-lg bg-surface p-6">
          {a.kind === 'music' ? <MusicIcon /> : <VoiceIcon />}
          <audio controls src={a.latest.url} className="w-full" />
        </div>
      ) : (
        <Pic src={a.latest.url} side={1280} alt={a.name} className="w-full rounded-lg" />
      )}
      {a.latest.views.length > 0 && (
        <div className="grid grid-cols-4 gap-2">
          {a.latest.views.map((v) => (
            <figure key={v.url + v.name} className="m-0 flex flex-col gap-1">
              <Pic
                src={v.url}
                alt={v.name}
                className="aspect-square w-full rounded bg-[#262837] object-contain"
              />
              <figcaption className="truncate text-[12px] text-muted">{v.name}</figcaption>
            </figure>
          ))}
        </div>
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
      {!isAudio(a.kind) && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btnQuiet} onClick={() => setEditing(true)}>
            Edit
          </button>
          {(a.kind === 'character' || a.kind === 'prop' || a.kind === 'scene') && (
            <button type="button" className={btnQuiet} onClick={() => setAdding(true)}>
              Add a view
            </button>
          )}
        </div>
      )}
      {unfinished.length > 0 && (
        <ul aria-label="Views being made" className="m-0 flex list-none flex-col p-0 text-[13px]">
          {unfinished.map((b) => (
            <li key={b.id} className="flex min-h-9 items-center gap-3">
              <span className="text-muted">{b.view_name || 'A view'} isn’t saved yet.</span>
              <Link to="/library/build" search={{ build: b.id }}>
                Open it
              </Link>
            </li>
          ))}
        </ul>
      )}
      {a.kind === 'music' && a.notes && (
        <p className="m-0 max-h-48 overflow-y-auto px-1 text-[13px] whitespace-pre-wrap text-muted">
          {a.notes}
        </p>
      )}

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

      {a.kind === 'character' && <CharacterVoice a={a} onChanged={onChanged} />}

      <TagEditor tags={a.tags} busy={save.isPending} onChange={(tags) => save.mutate({ tags })} />

      <label className={label}>
        Exact words used in every prompt
        <textarea
          className={`${field} min-h-24`}
          value={words ?? a.exact_words}
          placeholder={
            a.kind === 'voice'
              ? 'For example: a calm, low voice that counts slowly'
              : a.kind === 'music'
                ? 'For example: the hopeful main theme'
                : 'For example: a heavy steel trunk with dented corners'
          }
          onChange={(e) => setWords(e.target.value)}
          onBlur={() =>
            words !== undefined && words !== a.exact_words && save.mutate({ exact_words: words })
          }
        />
      </label>
      {(a.kind === 'character' || a.kind === 'prop' || a.kind === 'scene') && (
        <WordsCheck
          kind={a.kind}
          name={a.name}
          words={words ?? a.exact_words}
          about={a.notes}
          sha256={
            wordsPicture([{ name: a.latest.cover, sha256: a.latest.sha256 }, ...a.latest.views])!
              .sha256
          }
          onUse={(w) => {
            setWords(w);
            save.mutate({ exact_words: w });
          }}
        />
      )}

      <div className="flex flex-col gap-3">
        <h3 className="m-0 text-[15px] font-semibold">
          {locked
            ? `Used in ${live.length} shot${live.length === 1 ? '' : 's'}`
            : a.used_by.length
              ? 'Only used in archived projects'
              : 'Not used in any shot yet'}
        </h3>
        {a.used_by.length > 0 && (
          <div className="grid grid-cols-4 gap-2">
            {a.used_by.map((u) => (
              <span
                key={u.shot_id}
                title={u.archived ? `${u.project_name}, archived` : u.project_name}
                className={`rounded-md border border-line px-2 py-1 text-center text-xs ${u.archived ? 'text-muted opacity-60' : ''}`}
              >
                {u.shot_code}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {isAudio(a.kind) && (
          <label className={`${btnQuiet} cursor-pointer`}>
            Replace file
            <input
              type="file"
              className="sr-only"
              accept="audio/*"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) replace.mutate(f);
              }}
            />
          </label>
        )}
        <button
          type="button"
          className={btnQuiet}
          disabled={locked}
          onClick={() => setRemoving(true)}
        >
          Remove from library
        </button>
        {locked && (
          <span className="flex-[1_1_140px] text-[13px] text-muted">
            Shots in {projectNames(live)} still use it. Done with that project?{' '}
            <Link to="/">Archive it</Link>, then remove this.
          </span>
        )}
      </div>
      {(kind === 'character' || kind === 'prop' || kind === 'scene') && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/library/build"
              search={{ edit: id, kind, name: a.name }}
              className={btnQuiet}
            >
              Redo from this picture
            </Link>
            <Link
              to="/library/build"
              search={{ edit: id, kind, name: a.name, scratch: true }}
              className={btnLink}
            >
              Redo from scratch
            </Link>
          </div>
          <p className="m-0 text-[13px] text-muted">
            A redo saves as version {Math.max(...a.versions.map((v) => v.version)) + 1}. Projects
            and finished takes keep the version they use until you switch.
          </p>
        </div>
      )}
      {(made.data?.length ?? 0) > 0 && (
        <p className="m-0 flex flex-wrap items-center gap-x-3 text-[13px] text-muted">
          How it was made:
          <Link to="/library/build" search={{ build: made.data![0]!.id }}>
            Open the build chat
          </Link>
          {made.data!.length > 1 && <span>({made.data!.length} builds, newest first)</span>}
        </p>
      )}
      {a.versions.length > 1 && <Versions a={a} onChanged={changed} />}
      <ErrorText error={save.error ?? replace.error ?? pin.error} />
      {editing && <EditAssetDialog a={a} onClose={() => setEditing(false)} onSaved={changed} />}
      {adding && (a.kind === 'character' || a.kind === 'prop' || a.kind === 'scene') && (
        <AddViewDialog a={a} kind={a.kind} projectId={projectId} onClose={() => setAdding(false)} />
      )}
      {removing && (
        <Modal title={`Remove ${a.name} from the library?`} onClose={() => setRemoving(false)}>
          <p className="m-0 text-[15px]">
            This deletes {a.name} for good
            {a.versions.length > 1 && `, with all ${a.versions.length} versions`}. Finished takes
            stay as they are.
          </p>
          {a.used_by.length > 0 && (
            <p className="m-0 text-[15px] text-warn">
              {a.used_by.length} shot{a.used_by.length === 1 ? '' : 's'} in{' '}
              {projectNames(a.used_by)} (archived) will lose it. If you bring that project back,
              those shots will need another reference.
            </p>
          )}
          <ErrorText error={remove.error} />
          <div className="flex flex-wrap justify-end gap-3">
            <button type="button" className={btnQuiet} onClick={() => setRemoving(false)}>
              Keep it
            </button>
            <button
              type="button"
              className={`${btnPrimary} bg-warn!`}
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? 'Removing…' : 'Remove for good'}
            </button>
          </div>
        </Modal>
      )}
    </aside>
  );
}

function TagEditor({
  tags,
  busy,
  onChange,
}: {
  tags: string[];
  busy: boolean;
  onChange: (tags: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const t = draft.trim().toLowerCase();
    setDraft('');
    if (t && !tags.includes(t)) onChange([...tags, t]);
  };
  return (
    <div className="flex flex-col gap-2">
      <span className="text-[13px] text-muted">Tags</span>
      <div className="flex flex-wrap items-center gap-2">
        {tags.map((t) => (
          <span
            key={t}
            className="inline-flex min-h-8 items-center gap-1 rounded-full border border-line pr-1 pl-3 text-[13px]"
          >
            #{t}
            <button
              type="button"
              aria-label={`Remove tag ${t}`}
              disabled={busy}
              onClick={() => onChange(tags.filter((x) => x !== t))}
              className="inline-flex size-7 items-center justify-center rounded-full text-muted hover:bg-white/5 hover:text-ink"
            >
              ×
            </button>
          </span>
        ))}
        <input
          aria-label="Add a tag"
          className={`${field} w-36 py-1`}
          value={draft}
          placeholder="Add a tag"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              add();
            }
          }}
          onBlur={add}
        />
      </div>
    </div>
  );
}

const COMBINE_KINDS = ['character', 'costume', 'prop', 'scene'] as const;

/** Turns the pictures that share a tag into one asset: a main picture plus the rest as views. */
function CombineBar({
  tag,
  pictures,
  projectId,
  projectName,
  onDone,
}: {
  tag: string;
  pictures: Asset[];
  projectId?: string;
  projectName?: string;
  onDone: (r: z.infer<typeof CombineTagResult>) => void;
}) {
  const [name, setName] = useState(tag.replace(/^./, (c) => c.toUpperCase()));
  const [kind, setKind] = useState<(typeof COMBINE_KINDS)[number]>('character');
  const [main, setMain] = useState(pictures[0]!.id);
  const [tidy, setTidy] = useState(true);
  const combine = useMutation({
    mutationFn: () =>
      api.combineTag({
        tag,
        kind,
        name: name.trim() || undefined,
        main_id: main,
        project_id: projectId,
        remove_sources: tidy,
      }),
    onSuccess: onDone,
  });
  const n = pictures.length;
  return (
    <section
      aria-label={`Combine #${tag}`}
      className="flex flex-col gap-3.5 rounded-xl border border-accent-strong/60 bg-[#1f2030] p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-[15px] font-medium">
          Make one {KIND_ONE[kind].toLowerCase()} from #{tag}
        </h2>
        <span className="text-[13px] text-muted">
          {n} picture{n === 1 ? '' : 's'}. Pick the main one; the rest become its views.
        </span>
      </div>
      <div role="radiogroup" aria-label="Main picture" className="flex flex-wrap gap-2.5">
        {pictures.map((p) => (
          <label
            key={p.id}
            className={`flex w-[104px] cursor-pointer flex-col gap-1 rounded-lg p-1 text-[12px] ${main === p.id ? 'shadow-[0_0_0_2px_#161826,0_0_0_4px_#b5abfc]' : ''}`}
          >
            <input
              type="radio"
              name={`main-${tag}`}
              className="sr-only"
              checked={main === p.id}
              onChange={() => setMain(p.id)}
            />
            <Pic src={p.latest.url} alt="" className="aspect-square w-full rounded object-cover" />
            <span className="truncate">{p.name}</span>
            <span className="text-faint">{main === p.id ? 'Main' : 'View'}</span>
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className={`${label} flex-[1_1_200px]`}>
          Name
          <input className={field} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className={`${label} flex-[0_1_160px]`}>
          Save as
          <select
            className={field}
            value={kind}
            onChange={(e) => setKind(e.target.value as (typeof COMBINE_KINDS)[number])}
          >
            {COMBINE_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_ONE[k]}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={btnPrimary}
          disabled={combine.isPending || !name.trim()}
          onClick={() => combine.mutate()}
        >
          {combine.isPending ? 'Combining…' : `Combine into ${name.trim() || 'one'}`}
        </button>
      </div>
      <label className="flex items-center gap-3 text-sm">
        <input
          type="checkbox"
          className="size-[18px] flex-none accent-accent"
          checked={tidy}
          onChange={(e) => setTidy(e.target.checked)}
        />
        Remove the separate pictures afterwards (any a shot uses stay)
      </label>
      {projectName && (
        <p className="m-0 text-[13px] text-muted">It is also brought into {projectName}.</p>
      )}
      <ErrorText error={combine.error} />
    </section>
  );
}
