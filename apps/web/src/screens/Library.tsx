import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import {
  AssetKind,
  type Asset,
  type CombineTagResult,
  type StoryboardSummary,
} from '@studio/shared';
import type { z } from 'zod';
import { api } from '../api';
import { useCurrent } from '../state';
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
import { BoardCover, boardState } from '../components/Storyboard';

const isAudio = (k: AssetKind) => k === 'voice' || k === 'music';

const TAG_HELP =
  'Give pictures of one character the same tag, like front, side and face shots, then combine them into one character.';
const BOARDS_HELP = 'Open a storyboard’s panels to pick or retake them and merge again.';

function usedLine(a: Asset) {
  const n = a.used_by.length;
  return n === 0 ? 'Not in any shot' : `In ${n} shot${n === 1 ? '' : 's'}`;
}

export function LibraryScreen() {
  const qc = useQueryClient();
  const { projectId } = useCurrent();
  // The way back from a storyboard's page lands on the storyboards.
  const from = useSearch({ strict: false }).show === 'storyboards' ? 'storyboard' : undefined;
  const [kind, setKind] = useState<AssetKind | undefined>(from);
  const [onlyHere, setOnlyHere] = useState(false);
  const [importKind, setImportKind] = useState<AssetKind>('character');
  const [selected, setSelected] = useState<{ kind: AssetKind; id: string } | undefined>();
  const [news, setNews] = useState<string>();
  const [importTag, setImportTag] = useState('');
  const [tag, setTag] = useState<string | undefined>();
  const [makingMusic, setMakingMusic] = useState(false);
  const boards = useQuery({
    queryKey: ['library', 'storyboards'],
    queryFn: api.allStoryboards,
    refetchInterval: (q) =>
      q.state.data?.some((s) => s.storyboard.panels.some((p) => !p.picked)) ? 5000 : false,
  });
  const tags = useQuery({ queryKey: ['library', 'tags'], queryFn: api.tags });

  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const all = useQuery({ queryKey: ['library', {}], queryFn: () => api.library() });
  const pid = project.data?.project.id;
  const isHere = (a: Asset) => a.projects.some((p) => p.project_id === pid);
  const assets = (all.data ?? []).filter(
    (a) => (!kind || a.kind === kind) && (!onlyHere || isHere(a)) && (!tag || a.tags.includes(tag)),
  );
  const tagged = tag
    ? (all.data ?? []).filter(
        (a) => !isAudio(a.kind) && a.kind !== 'storyboard' && a.tags.includes(tag),
      )
    : [];
  // A storyboard is a library item once merged; before that it waits here for its panels.
  const open = (boards.data ?? []).filter((s) => !s.asset_id);
  const openShown = open.filter(
    (s) => (!kind || kind === 'storyboard') && !tag && (!onlyHere || s.project_id === pid),
  );
  const boardOf = (id: string) => boards.data?.find((s) => s.asset_id === id);
  const counts = (k?: AssetKind) =>
    (all.data ?? []).filter((a) => !k || a.kind === k).length +
    (!k || k === 'storyboard' ? open.length : 0);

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
        setKind(undefined);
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
                  .filter((k) => k !== 'voice' && k !== 'storyboard')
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

        <p id="tag-help" className="m-0 -mt-2 text-[13px] text-muted">
          {kind === 'storyboard' ? BOARDS_HELP : TAG_HELP}
        </p>

        {(tags.data?.length ?? 0) > 0 && (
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

        {tag && tagged.length > 0 && (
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
              setKind('music');
              setNews(
                `Queued ${n} track${n === 1 ? '' : 's'}. ${n === 1 ? 'It lands' : 'They land'} here when a pod finishes; follow along on Render, Queue.`,
              );
            }}
          />
        )}
        {bring.isPending && <p className="m-0 text-sm text-muted">Importing…</p>}
        {news && <p className="m-0 text-sm">{news}</p>}
        <ErrorText error={bring.error ?? all.error} />

        {all.isPending ? (
          <Spinner label="Loading the library" />
        ) : assets.length + openShown.length === 0 ? (
          <p className="m-0 text-muted">
            {kind === 'music'
              ? 'No music yet. Make some, or import a track as Music.'
              : kind === 'storyboard'
                ? 'No storyboards yet. Press Make a storyboard first in a shot’s chat on Direct.'
                : 'Nothing here yet. Import images or voice clips to start your library.'}
          </p>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(220px,100%),1fr))] gap-4">
            {openShown.map((s) => (
              <OpenBoard key={s.storyboard.id} s={s} />
            ))}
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
                    <Pic src={a.latest.url} alt="" className="h-full w-full object-cover" />
                  )}
                </span>
                <span className="text-[15px] text-ink">
                  {a.name}
                  <br />
                  <span className="text-[13px] text-muted">
                    {usedLine(a)}
                    {boardOf(a.id)?.storyboard.sheet_current === false && ', merge again'}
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

      {shown && (
        <AssetPanel
          key={shown.id}
          kind={shown.kind}
          id={shown.id}
          projectId={project.data?.project.id}
          projectName={project.data?.project.name}
          pinned={
            all.data?.find((a) => a.id === shown.id)?.projects.find((p) => p.project_id === pid)
              ?.version
          }
          board={boardOf(shown.id)}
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

/** A storyboard that isn't merged yet; its page is where that happens. */
function OpenBoard({ s }: { s: StoryboardSummary }) {
  return (
    <Link
      to="/library/storyboards/$shotId"
      params={{ shotId: s.shot_id }}
      search={{ version: s.storyboard.number }}
      className="flex flex-col gap-3 rounded-xl border border-transparent p-3 text-left no-underline hover:border-line"
    >
      <span className="block aspect-[4/3] w-full overflow-hidden rounded-lg bg-surface">
        <BoardCover b={s.storyboard} alt="" />
      </span>
      <span className="text-[15px] text-ink">
        {s.shot_title}, storyboard {s.storyboard.number}
        <br />
        <span className="text-[13px] text-muted">
          {s.shot_code}, {boardState(s.storyboard, s.in_use).toLowerCase()}
        </span>
      </span>
    </Link>
  );
}

function AssetPanel(props: {
  kind: AssetKind;
  id: string;
  projectId?: string;
  projectName?: string;
  pinned?: number;
  /** The storyboard it was merged from. */
  board?: StoryboardSummary;
  onChanged: () => void;
  onRemoved: () => void;
}) {
  const { kind, id, projectId, projectName, pinned, board, onChanged } = props;
  const asset = useQuery({ queryKey: ['asset', id], queryFn: () => api.asset(kind, id) });
  // The build chats that made it, newest first.
  const made = useQuery({
    queryKey: ['builds-for', id],
    queryFn: () => api.builds(undefined, id),
    enabled: kind === 'character' || kind === 'prop' || kind === 'scene',
  });
  const [words, setWords] = useState<string>();
  const [name, setName] = useState<string>();
  const a = asset.data;
  const isBoard = kind === 'storyboard';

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
  const locked = a.used_by.length > 0;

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
      {a.kind === 'music' && a.notes && (
        <p className="m-0 max-h-48 overflow-y-auto px-1 text-[13px] whitespace-pre-wrap text-muted">
          {a.notes}
        </p>
      )}

      {board && (
        <div className="flex flex-col items-start gap-3">
          <p className="m-0 text-sm text-muted">
            {board.shot_code}, {board.shot_title}, in {board.project_name}.{' '}
            {boardState(board.storyboard, board.in_use)}.
          </p>
          <Link
            to="/library/storyboards/$shotId"
            params={{ shotId: board.shot_id }}
            search={{ version: board.storyboard.number }}
            className={btnPrimary}
          >
            Open its panels
          </Link>
        </div>
      )}

      {projectId && !isBoard && (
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

      <TagEditor tags={a.tags} busy={save.isPending} onChange={(tags) => save.mutate({ tags })} />

      {!isBoard && (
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
      )}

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
        {!isBoard && (
          <label className={`${btnQuiet} cursor-pointer`}>
            Replace file
            <input
              type="file"
              className="sr-only"
              accept={isAudio(a.kind) ? 'audio/*' : 'image/png,image/jpeg,image/webp,image/gif'}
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
            A redo saves as version {a.current_version + 1}. Projects and finished takes keep the
            version they use until you switch.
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
      {a.versions.length > 1 && !isBoard && (
        <p className="m-0 text-[13px] text-muted">
          {a.versions.length} versions kept. Projects keep the version they started with until you
          switch.
        </p>
      )}
      <ErrorText error={save.error ?? replace.error ?? pin.error ?? remove.error} />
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
