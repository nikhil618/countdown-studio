import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { Conversation, ConversationList } from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import { useExperimental } from '../components/experimental';
import { Chip, ErrorText, btn, btnLink, btnPrimary, btnQuiet, input } from '../components/ui';
import { ago, useNow } from '../components/time';
import type { ChatsKind, ChatsSearch, ChatsShow } from '../router';
import { Pic } from '../components/Pic';
import { Spinner } from '../components/Spinner';

const SHOWS: [ChatsShow, string][] = [
  ['active', 'All open'],
  ['needs_you', 'Needs you'],
  ['working', 'In progress'],
  ['saved', 'Saved'],
  ['starred', 'Starred'],
  ['archived', 'Archived'],
];
const KINDS: [ChatsKind | undefined, string][] = [
  [undefined, 'Everything'],
  ['director', 'Director'],
  ['character', 'Characters'],
  ['prop', 'Props'],
  ['scene', 'Places'],
  ['storyboard', 'Storyboards'],
];
const KIND_WORD: Record<Conversation['kind'], string> = {
  director: 'Director',
  character: 'Character',
  prop: 'Prop',
  scene: 'Place',
  storyboard: 'Storyboard',
};
const STATUS: Record<Conversation['status'], { word: string; dot: string; tone: string }> = {
  needs_you: { word: 'Needs you', dot: '#b5abfc', tone: 'text-accent' },
  making: { word: 'Making', dot: '#f2c94c', tone: 'text-[#f2c94c]' },
  waiting: { word: 'Waiting for a pod', dot: '#f2c94c', tone: 'text-[#f2c94c]' },
  saved: { word: 'Saved', dot: '#6fcf97', tone: 'text-[#9fe0b8]' },
  paused: { word: 'Paused', dot: '#75798c', tone: 'text-muted' },
};
const EMPTY: Record<ChatsShow, string> = {
  active: 'No conversations yet. Talk to the Director in Direct, or build an asset.',
  needs_you: 'Nothing is waiting on you.',
  working: 'Nothing is rendering or waiting for a pod.',
  saved: 'No builds saved to the library yet.',
  starred: 'Star a conversation to keep it here.',
  archived: 'Nothing archived.',
};

export function matches(c: Conversation, s: ChatsSearch): boolean {
  const show = s.show ?? 'active';
  if (show === 'archived' ? !c.archived : c.archived) return false;
  if (show === 'needs_you' && c.status !== 'needs_you') return false;
  if (show === 'working' && c.status !== 'making' && c.status !== 'waiting' && !c.pending)
    return false;
  if (show === 'saved' && c.status !== 'saved') return false;
  if (show === 'starred' && !c.starred) return false;
  if (s.kind && c.kind !== s.kind) return false;
  if (s.tag && !c.tags.includes(s.tag)) return false;
  if (s.q) {
    const q = s.q.toLowerCase();
    if (![c.title, c.last_text, ...c.tags].some((t) => t.toLowerCase().includes(q))) return false;
  }
  return true;
}

export function ChatsScreen() {
  const { projectId } = useCurrent();
  const s = useSearch({ strict: false }) as ChatsSearch;
  const navigate = useNavigate();
  const go = (patch: Partial<Record<keyof ChatsSearch, string | null>>) =>
    void navigate({
      to: '/chats',
      search: (old) => {
        const next: Record<string, unknown> = { ...old, ...patch };
        for (const k of Object.keys(next)) if (next[k] === null || next[k] === '') delete next[k];
        return next as ChatsSearch;
      },
      replace: true,
    });
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const list = useQuery({
    queryKey: ['conversations', projectId],
    queryFn: () => api.conversations(projectId!),
    enabled: !!projectId && project.isSuccess,
    refetchInterval: 3000,
  });
  const [q, setQ] = useState(s.q ?? '');
  const experimental = useExperimental();

  if (!projectId || project.isError)
    return (
      <main className="mx-auto flex max-w-xl flex-col gap-3 px-6 pt-16 text-center">
        <h1 className="m-0 text-2xl font-medium">Open a project first</h1>
        <p className="m-0 text-muted">
          Chats shows the conversations in one project. <Link to="/">Choose a project</Link>.
        </p>
      </main>
    );

  const all = list.data?.conversations ?? [];
  const shown = all.filter((c) => matches(c, s));
  const show = s.show ?? 'active';
  // Two chats: the Director, and the Library with every build in it.
  const count = (x: ChatsShow) => groupsOf(all.filter((c) => matches(c, { show: x }))).length;
  const groups = groupsOf(shown);

  return (
    <main className="mx-auto box-border flex w-full max-w-[1200px] flex-col gap-6 px-6 pt-6 pb-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="m-0 text-2xl font-medium tracking-tight">Chats</h1>
          <p className="m-0 text-[15px] text-muted">
            Every conversation in {project.data?.project.name ?? 'this project'}: the Director, with
            a chat for the whole film and one for each shot, and the Library with each asset build
            and storyboard. Pick up any of them where you left off.
          </p>
        </div>
        {!groups.some((g) => g.type === 'library') && (
          <Link to="/library/build" search={{ fresh: true }} className={btnQuiet}>
            New build
          </Link>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <div role="group" aria-label="Which conversations" className="flex flex-wrap gap-2">
          {SHOWS.map(([k, l]) => (
            <Chip key={k} on={k === show} onClick={() => go({ show: k === 'active' ? null : k })}>
              {l}
              {list.data && <span className="ml-1.5 text-faint">{count(k)}</span>}
            </Chip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="What they're about" className="flex flex-wrap gap-2">
            {KINDS.filter(
              ([k]) =>
                k !== 'storyboard' || experimental || k === s.kind || all.some((c) => c.kind === k),
            ).map(([k, l]) => (
              <Chip key={l} on={k === s.kind} onClick={() => go({ kind: k ?? null })}>
                {l}
              </Chip>
            ))}
          </div>
          <label className="ml-auto flex items-center gap-2 text-[13px] text-muted">
            <span className="sr-only">Search</span>
            <input
              type="search"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                go({ q: e.target.value.trim() || null });
              }}
              placeholder="Search names, messages and tags"
              className={`${input} w-[280px] max-w-full`}
            />
          </label>
        </div>
        {(list.data?.tags.length ?? 0) > 0 && (
          <div role="group" aria-label="Tags" className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-muted">Tags</span>
            {list.data!.tags.map((t) => (
              <Chip
                key={t.tag}
                on={s.tag === t.tag}
                onClick={() => go({ tag: s.tag === t.tag ? null : t.tag })}
              >
                {t.tag}
                <span className="ml-1.5 text-faint">{t.count}</span>
              </Chip>
            ))}
          </div>
        )}
      </div>

      <ErrorText error={list.error} />
      {list.isPending && <Spinner label="Loading chats" />}
      {list.isSuccess && groups.length === 0 && (
        <p className="m-0 text-[15px] text-muted">
          {s.kind || s.tag || s.q ? 'No conversations match.' : EMPTY[show]}
        </p>
      )}
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {groups.map((g) =>
          g.type === 'director' ? (
            <GroupCard
              key="director"
              title="Director"
              kind="Whole film and shot chats"
              unit="chat"
              label="Director chats"
              items={g.items}
              projectId={projectId}
              tagSuggestions={list.data?.tags ?? []}
            />
          ) : (
            <GroupCard
              key="library"
              title="Library"
              kind="Asset builds and storyboards"
              unit="build"
              label="Builds"
              items={g.items}
              projectId={projectId}
              tagSuggestions={list.data?.tags ?? []}
              action={
                <Link
                  to="/library/build"
                  search={{ fresh: true }}
                  className={`${btnLink} ml-auto min-h-9`}
                >
                  New build
                </Link>
              }
            />
          ),
        )}
      </ul>
    </main>
  );
}

type Group = { type: 'director' | 'library'; items: Conversation[]; last: string };

/** Every Director chat together, and every build and storyboard as the Library, newest first. */
export function groupsOf(list: Conversation[]): Group[] {
  const director = list.filter((c) => c.type === 'director');
  const builds = list.filter((c) => c.type !== 'director');
  const out: Group[] = [];
  if (director.length) out.push({ type: 'director', items: director, last: director[0]!.last_at });
  if (builds.length)
    out.push({
      type: 'library',
      items: builds,
      last: builds.reduce((a, c) => (c.last_at > a ? c.last_at : a), ''),
    });
  return out.sort((a, b) => b.last.localeCompare(a.last));
}

/** The Director's chats, or the Library's builds, with what they need added up. */
function GroupCard({
  title,
  kind,
  unit,
  label,
  items,
  action,
  projectId,
  tagSuggestions,
}: {
  title: string;
  kind: string;
  unit: string;
  label: string;
  items: Conversation[];
  action?: React.ReactNode;
  projectId: string;
  tagSuggestions: ConversationList['tags'];
}) {
  const needs = items.filter((c) => c.status === 'needs_you').length;
  const working = items.filter((c) => c.status === 'making' || c.status === 'waiting').length;
  const status: Conversation['status'] = needs ? 'needs_you' : working ? 'making' : 'paused';
  const st = STATUS[status];
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const summary = [
    needs && `${plural(needs, unit)} need${needs === 1 ? 's' : ''} you`,
    working && `${working} making`,
    `${plural(items.length, unit)} in all`,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <li className="flex flex-col gap-1 rounded-xl border border-line bg-[#1b1d2c] p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2">
        <h2 className="m-0 text-[17px] font-medium">{title}</h2>
        <span className="rounded-full border border-line px-2 text-[12px] leading-5 text-muted">
          {kind}
        </span>
        <span className={`inline-flex items-center gap-1.5 text-[13px] ${st.tone}`}>
          <span
            aria-hidden="true"
            className="h-2 w-2 rounded-full"
            style={{ background: st.dot }}
          />
          {st.word}
        </span>
        <span className="text-[15px] text-[#cfd3e5]">{summary}.</span>
        {action}
      </div>
      <ul aria-label={label} className="m-0 flex list-none flex-col p-0">
        {items.map((c) => (
          <Row key={c.key} c={c} projectId={projectId} tagSuggestions={tagSuggestions} />
        ))}
      </ul>
    </li>
  );
}

function Row({
  c,
  projectId,
  tagSuggestions,
}: {
  c: Conversation;
  projectId: string;
  tagSuggestions: ConversationList['tags'];
}) {
  const qc = useQueryClient();
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const [tag, setTag] = useState('');
  const [pick, setPick] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const key = ['conversations', projectId];
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key });
    if (c.build_id) void qc.invalidateQueries({ queryKey: ['build', c.build_id] });
  };
  // Star, tags and archive show at once; the server's answer follows.
  const mark = useMutation({
    mutationFn: (body: { starred?: boolean; tags?: string[]; archived?: boolean }) =>
      api.patchConversation(c.key, body),
    onMutate: (body) => {
      qc.setQueryData<ConversationList>(key, (old) =>
        old
          ? {
              ...old,
              conversations: old.conversations.map((x) =>
                x.key === c.key ? { ...x, ...body } : x,
              ),
            }
          : old,
      );
    },
    onSettled: refresh,
  });
  const accept = useMutation({
    mutationFn: (job: string) => api.acceptLook(c.build_id!, job),
    onSuccess: () => {
      setPick(null);
      setOpen(false);
      refresh();
    },
  });
  const views = useMutation({
    mutationFn: () => api.acceptView(c.build_id!, 'all'),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api.deleteConversation(c.key),
    onSuccess: () => {
      qc.setQueryData<ConversationList>(key, (old) =>
        old ? { ...old, conversations: old.conversations.filter((x) => x.key !== c.key) } : old,
      );
      if (c.build_id) qc.removeQueries({ queryKey: ['build', c.build_id] });
      if (c.type === 'storyboard')
        for (const k of ['storyboards', 'storyboard-chat', 'library', 'preflight'])
          void qc.invalidateQueries({ queryKey: [k] });
      if (c.type === 'director') void qc.invalidateQueries({ queryKey: ['chat', projectId] });
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const pictures = c.pending + c.done;
  const deleteNote =
    c.type === 'build'
      ? `Its chat and ${pictures ? `${pictures} ${pictures === 1 ? 'picture' : 'pictures'}` : 'pictures'} go for good.${c.saved_asset_id ? ' The asset it saved stays in the library.' : ''}`
      : c.type === 'storyboard'
        ? 'Its messages, every storyboard made in it and their pictures go for good. The shot stays.'
        : 'Every message and suggested change goes for good. Your shots and their renders stay.';
  const st = STATUS[c.status];
  const addTag = () => {
    const t = tag.trim().toLowerCase();
    setTag('');
    if (t && !c.tags.includes(t)) mark.mutate({ tags: [...c.tags, t] });
  };
  const decide = c.options.length > 0 || c.views_to_accept > 0;
  const chatLink =
    c.type === 'build' ? (
      <Link to="/library/build" search={{ build: c.build_id! }} className={btnPrimary}>
        Open chat
      </Link>
    ) : c.type === 'storyboard' ? (
      <Link
        to="/library/storyboards/$shotId"
        params={{ shotId: c.shot_id! }}
        className={btnPrimary}
      >
        Open chat
      </Link>
    ) : (
      <Link
        to="/direct"
        search={{
          chat: c.shot_id ? 'shot' : 'film',
          ...(c.shot_id && { shot: c.shot_id }),
          ...(c.turn_id && { turn: c.turn_id }),
        }}
        className={btnPrimary}
      >
        Open chat
      </Link>
    );

  return (
    <li className="flex flex-col gap-3 border-t border-line py-4 last:pb-1">
      <div className="flex flex-wrap items-start gap-4">
        <Thumbs c={c} />
        <div className="flex min-w-[240px] flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="m-0 text-[17px] font-medium">{c.title}</h2>
            <span className="rounded-full border border-line px-2 text-[12px] leading-5 text-muted">
              {KIND_WORD[c.kind]}
            </span>
            <span className={`inline-flex items-center gap-1.5 text-[13px] ${st.tone}`}>
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full"
                style={{ background: st.dot }}
              />
              {st.word}
            </span>
          </div>
          <p className="m-0 text-[15px] text-[#cfd3e5]">{c.status_text}</p>
          {c.last_text && (
            <p className="m-0 line-clamp-2 text-[13px] text-muted">“{c.last_text}”</p>
          )}
          <p className="m-0 text-[13px] text-faint">
            {c.messages} {c.messages === 1 ? 'message' : 'messages'}
            {c.pending + c.done > 0 &&
              `, ${c.pending ? `${c.pending} rendering or waiting, ` : ''}${c.done} done`}
            {c.last_at && `, last ${ago(c.last_at, now)} ago`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={c.starred}
            aria-label={c.starred ? `Unstar ${c.title}` : `Star ${c.title}`}
            onClick={() => mark.mutate({ starred: !c.starred })}
            className={`inline-flex h-11 w-11 items-center justify-center rounded-lg hover:bg-white/5 ${c.starred ? 'text-[#f2c94c]' : 'text-muted'}`}
          >
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
              <path
                d="M10 2.5l2.3 4.8 5.2.7-3.8 3.6.9 5.2L10 14.3l-4.6 2.5.9-5.2L2.5 8l5.2-.7z"
                fill={c.starred ? 'currentColor' : 'none'}
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          {decide && (
            <button
              type="button"
              className={btnQuiet}
              aria-expanded={open}
              onClick={() => setOpen((x) => !x)}
            >
              {c.options.length ? 'Pick here' : 'Review views'}
            </button>
          )}
          {chatLink}
        </div>
      </div>

      {open && c.options.length > 0 && (
        <div className="flex flex-col gap-3 border-t border-line pt-3">
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(200px,100%),1fr))] gap-3">
            {c.options.map((o, i) => (
              <button
                key={o.job_id}
                type="button"
                aria-pressed={pick === o.job_id}
                aria-label={`Option ${i + 1}`}
                disabled={o.status !== 'ready'}
                onClick={() => setPick(o.job_id)}
                className={`flex flex-col gap-1.5 rounded-lg text-left ${pick === o.job_id ? 'shadow-[0_0_0_2px_#1b1d2c,0_0_0_4px_#b5abfc]' : ''}`}
              >
                <span className="block aspect-video w-full overflow-hidden rounded-lg bg-[#262837]">
                  {o.url && <Pic src={o.url} alt="" className="h-full w-full object-cover" />}
                </span>
                <span className="text-sm">Option {i + 1}</span>
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className={btnPrimary}
              disabled={!pick || accept.isPending}
              onClick={() => pick && accept.mutate(pick)}
            >
              {pick
                ? `Accept option ${c.options.findIndex((o) => o.job_id === pick) + 1}`
                : 'Pick an option first'}
            </button>
            <span className="text-[13px] text-muted">
              Accepting starts its views, the same as in the build.
            </span>
          </div>
          <ErrorText error={accept.error} />
        </div>
      )}
      {open && !c.options.length && c.views_to_accept > 0 && (
        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
          {c.thumbs[0] && (
            <Pic src={c.thumbs[0]} alt="" className="h-20 w-36 rounded-lg object-cover" />
          )}
          <button
            type="button"
            className={btnPrimary}
            disabled={views.isPending}
            onClick={() => views.mutate()}
          >
            Accept all {c.views_to_accept} {c.views_to_accept === 1 ? 'view' : 'views'}
          </button>
          <Link to="/library/build" search={{ build: c.build_id! }} className={btnLink}>
            Look at each one first
          </Link>
          <ErrorText error={views.error} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {c.tags.map((t) => (
          <span
            key={t}
            className="inline-flex min-h-8 items-center gap-1 rounded-full border border-line pr-1 pl-3 text-[13px]"
          >
            {t}
            <button
              type="button"
              aria-label={`Remove tag ${t}`}
              onClick={() => mark.mutate({ tags: c.tags.filter((x) => x !== t) })}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-muted hover:bg-white/5 hover:text-ink"
            >
              ×
            </button>
          </span>
        ))}
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            addTag();
          }}
        >
          <label className="sr-only" htmlFor={`tag-${c.key}`}>
            Add a tag to {c.title}
          </label>
          <input
            id={`tag-${c.key}`}
            list={`tags-${c.key}`}
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            placeholder="Add a tag"
            maxLength={40}
            className="min-h-8 w-[140px] rounded-full border border-line bg-transparent px-3 text-[13px] text-ink placeholder:text-faint"
          />
          <datalist id={`tags-${c.key}`}>
            {tagSuggestions
              .filter((t) => !c.tags.includes(t.tag))
              .map((t) => (
                <option key={t.tag} value={t.tag} />
              ))}
          </datalist>
        </form>
        <button
          type="button"
          className={`${btnLink} ml-auto min-h-9`}
          onClick={() => mark.mutate({ archived: !c.archived })}
        >
          {c.archived ? 'Bring back' : 'Archive'}
        </button>
        <button
          type="button"
          className={`${btn} min-h-9 border border-transparent bg-transparent text-[#f2a7a7]! hover:bg-[rgba(235,87,87,0.12)]`}
          aria-expanded={confirmDelete}
          onClick={() => setConfirmDelete((x) => !x)}
        >
          Delete
        </button>
      </div>
      {confirmDelete && (
        <div
          role="group"
          aria-label={`Delete ${c.title}`}
          className="flex flex-wrap items-center gap-3 rounded-lg border border-[rgba(235,87,87,0.4)] bg-[rgba(235,87,87,0.08)] p-3"
        >
          <p className="m-0 min-w-[220px] flex-1 text-[15px]">
            Delete {c.type === 'build' ? c.title : `the ${c.title} chat`}? {deleteNote} This can’t
            be undone.
          </p>
          <button
            type="button"
            className={btnQuiet}
            onClick={() => setConfirmDelete(false)}
            disabled={remove.isPending}
          >
            Keep it
          </button>
          <button
            type="button"
            className={`${btn} bg-[#eb5757] text-white! hover:brightness-110`}
            onClick={() => remove.mutate()}
            disabled={remove.isPending}
          >
            {remove.isPending ? 'Deleting…' : 'Delete for good'}
          </button>
        </div>
      )}
      <ErrorText error={mark.error} />
      <ErrorText error={remove.error} />
    </li>
  );
}

function Thumbs({ c }: { c: Conversation }) {
  if (c.type === 'director')
    return (
      <span
        aria-hidden="true"
        className="flex h-[72px] w-[128px] flex-none items-center justify-center rounded-lg bg-[#262837] text-[13px] text-muted"
      >
        <svg width="28" height="28" viewBox="0 0 28 28" fill="none">
          <path
            d="M5 7.5A2.5 2.5 0 017.5 5h13A2.5 2.5 0 0123 7.5v9a2.5 2.5 0 01-2.5 2.5H12l-5 4v-4h0A2 2 0 015 17z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  if (c.thumbs.length <= 1)
    return (
      <span className="block h-[72px] w-[128px] flex-none overflow-hidden rounded-lg bg-[#262837]">
        {c.thumbs[0] && <Pic src={c.thumbs[0]} alt="" className="h-full w-full object-cover" />}
      </span>
    );
  return (
    <span className="grid h-[72px] w-[128px] flex-none grid-cols-2 gap-0.5 overflow-hidden rounded-lg bg-[#262837]">
      {c.thumbs.slice(0, 4).map((u) => (
        <Pic key={u} src={u} alt="" className="h-full w-full object-cover" />
      ))}
    </span>
  );
}
