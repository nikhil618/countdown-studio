import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  BUILD_VIEWS,
  type AssetBuild,
  type Attachment,
  type BuildKind,
  type BuildPicture,
} from '@studio/shared';
import { ApiError, api } from '../api';
import { useCurrent } from '../state';
import type { BuildSearch } from '../router';
import { DebugPrompts } from '../components/DebugPrompts';
import { Markdown } from '../components/Markdown';
import { ChatResizer } from '../components/ChatResizer';
import {
  AttachButton,
  PendingAttachments,
  SentAttachments,
  dropProps,
  useAttachments,
} from '../components/Attachments';
import { UseFromLibrary } from '../components/UseFromLibrary';
import { ErrorText, btnLink, btnPrimary, btnQuiet, input } from '../components/ui';
import { Pic } from '../components/Pic';
import { Spinner } from '../components/Spinner';

const KINDS: [BuildKind, string][] = [
  ['character', 'Character'],
  ['prop', 'Prop'],
  ['scene', 'Scene'],
];
const HINT: Record<BuildKind, string> = {
  character: 'Age, build, hair, clothes, anything they always carry',
  prop: 'What it is, what it’s made of, how big',
  scene: 'Where it is, the light, what’s in it',
};
const RING = 'shadow-[0_0_0_2px_#161826,0_0_0_4px_#b5abfc]';

/** A build nothing has been said or made in yet: a blank page to reuse instead of piling up. */
const blankBuild = (x: AssetBuild) =>
  !x.saved_asset_id && !x.edit_asset_id && !x.rounds.length && !x.chat.some((m) => m.you);

/**
 * Which build to show when the address names none: the unfinished build of the asked-for name,
 * else the latest unfinished one (unless asked for a new one), else a new build that may reuse
 * an untouched, unnamed blank page. A named blank page is never reused for another name.
 */
export function chooseBuild(
  open: AssetBuild[],
  ask: { kind?: BuildKind; name?: string; fresh?: boolean },
): { open?: AssetBuild; reuse?: AssetBuild } {
  if (ask.name) {
    const want = ask.name.trim().toLowerCase();
    const same = open.find(
      (x) => x.name.trim().toLowerCase() === want && (!ask.kind || x.kind === ask.kind),
    );
    if (same) return { open: same };
  } else if (!ask.fresh && !ask.kind && open[0]) return { open: open[0] };
  return { reuse: open.find((x) => blankBuild(x) && !x.name.trim()) };
}

export function BuildAssetScreen() {
  const { projectId } = useCurrent();
  const qc = useQueryClient();
  const navigate = useNavigate();
  // The Director's "Build this" buttons open here with the kind, name and look filled in.
  const ask = useSearch({ strict: false }) as BuildSearch;
  const buildId = ask.build ?? null;
  // Nothing is made until they press Send, so the Director's look is only a draft.
  const asked = ask.about ? (ask.name ? `${ask.name}: ${ask.about}` : ask.about) : null;
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  const pid = project.data?.project.id;
  const projectSettled = !projectId || project.isFetched;
  const recent = useQuery({
    queryKey: ['builds', pid ?? ''],
    queryFn: () => api.builds(pid),
    enabled: projectSettled,
  });
  const chats = useQuery({
    queryKey: ['conversations', pid],
    queryFn: () => api.conversations(pid!),
    enabled: !!pid,
  });
  const build = useQuery({
    queryKey: ['build', buildId],
    queryFn: () => api.build(buildId!),
    enabled: !!buildId,
    refetchInterval: (q) => (making(q.state.data) ? 2000 : false),
    // A deleted build won't come back, so don't keep asking for it.
    retry: (n, e) => !isGone(e) && n < 3,
  });
  // The build goes in the address, so Back, refresh and links all come back to this chat.
  const show = (id: string, replace = true) =>
    void navigate({
      to: '/library/build',
      search: {
        build: id,
        ...(asked && { about: ask.about, name: ask.name }),
        ...(ask.from && { from: ask.from }),
      },
      replace,
    });
  const start = useMutation({
    mutationFn: async (a: {
      kind: BuildKind;
      name?: string;
      reuse?: AssetBuild;
      fresh?: boolean;
      edit?: { asset_id: string; from_current: boolean };
    }) =>
      a.reuse
        ? a.reuse.kind === a.kind && (!a.name || a.reuse.name === a.name)
          ? a.reuse
          : api.patchBuild(a.reuse.id, { kind: a.kind, ...(a.name && { name: a.name }) })
        : api.createBuild({
            kind: a.kind,
            project_id: pid,
            name: a.name,
            ...(a.edit && {
              edit_asset_id: a.edit.asset_id,
              edit_from_current: a.edit.from_current,
            }),
          }),
    onSuccess: (b, a) => {
      qc.setQueryData(['build', b.id], b);
      void qc.invalidateQueries({ queryKey: ['builds'] });
      show(b.id, !a.fresh);
    },
  });
  // With no build in the address, reopen where they left off instead of starting over.
  const started = useRef(false);
  // A link to a build that was deleted: drop it from the address and carry on as if none was named.
  const gone = useRef(new Set<string>());
  const buildGone = isGone(build.error);
  useEffect(() => {
    if (!buildId || !buildGone) return;
    gone.current.add(buildId);
    started.current = false;
    void navigate({ to: '/library/build', search: { ...ask, build: undefined }, replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildId, buildGone]);
  useEffect(() => {
    if (buildId || started.current || !recent.isFetched || (pid && !chats.isFetched)) return;
    started.current = true;
    const archived = new Set(
      (chats.data?.conversations ?? []).filter((c) => c.archived).map((c) => c.build_id),
    );
    const open = (recent.data ?? []).filter(
      (x) => !x.saved_asset_id && !archived.has(x.id) && !gone.current.has(x.id),
    );
    if (ask.edit) {
      // Redo from the Library: carry on an unfinished redo of the same kind, else start one.
      const fromCurrent = !ask.scratch;
      const same = open.find(
        (x) => x.edit_asset_id === ask.edit && x.edit_from_current === fromCurrent,
      );
      if (same) show(same.id);
      else
        start.mutate({
          kind: ask.kind ?? 'character',
          fresh: true,
          edit: { asset_id: ask.edit, from_current: fromCurrent },
        });
      return;
    }
    const pick = chooseBuild(open, ask);
    if (pick.open) show(pick.open.id);
    else start.mutate({ kind: ask.kind ?? 'character', name: ask.name, reuse: pick.reuse });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildId, recent.isFetched, chats.isFetched, pid]);

  const b = build.data;
  const others = (chats.data?.conversations ?? []).filter(
    (c) => c.type === 'build' && c.build_id !== buildId && !c.archived,
  ).length;

  return (
    <main className="flex min-h-0 flex-1 flex-wrap xl:h-[calc(100vh-56px)] xl:flex-nowrap">
      {b ? (
        <Builder
          key={b.id}
          b={b}
          projectName={project.data?.project.name}
          initialDraft={b.rounds.length || b.chat.some((m) => m.you) ? '' : (asked ?? '')}
          from={ask.from}
          others={others}
          onKind={(k) =>
            start.mutate({ kind: k, reuse: blankBuild(b) ? b : undefined, fresh: !blankBuild(b) })
          }
          onNew={() => start.mutate({ kind: b.kind, fresh: true })}
          starting={start.isPending}
        />
      ) : (
        <div className="flex-1 p-8 text-muted">
          {start.error || (build.error && !buildGone) ? (
            <ErrorText error={start.error ?? build.error} />
          ) : (
            <Spinner label="Opening the build" />
          )}
        </div>
      )}
    </main>
  );
}

const isGone = (e: unknown) => e instanceof ApiError && e.status === 404;

const making = (b?: AssetBuild) =>
  !!b &&
  [...b.rounds.flatMap((r) => r.options), ...b.views].some(
    (p) => p.status === 'making' || p.status === 'waiting',
  );

type QueueRow = {
  key: string;
  name: string;
  sub: string;
  state: string;
  dot: string;
  tone: string;
  pending: boolean;
  failed: boolean;
  /** The round whose chat message sent it; null for views. */
  round: number | null;
};

/** Every render this build sent, newest first: each round of options, then each view. */
export function queueOf(b: AssetBuild): QueueRow[] {
  const row = (key: string, name: string, pics: BuildPicture[], round: number | null): QueueRow => {
    const waiting = pics.find((p) => p.status === 'waiting');
    const making = pics.some((p) => p.status === 'making');
    const held = pics.some((p) => p.status === 'held');
    const failed = pics.filter((p) => p.status === 'failed').length;
    const pending = making || !!waiting;
    const state = making
      ? 'Rendering'
      : waiting
        ? 'Waiting'
        : held
          ? 'On hold'
          : failed === pics.length
            ? 'Failed'
            : 'Done';
    return {
      key,
      name,
      round,
      pending,
      failed: state === 'Failed',
      sub:
        held && !pending
          ? 'Made once you approve a look'
          : pending
            ? (waiting?.waiting_for ?? `${b.kind[0]!.toUpperCase()}${b.kind.slice(1)} workflow`)
            : failed && state !== 'Failed'
              ? `${pics.length - failed} of ${pics.length} came back`
              : `${b.kind[0]!.toUpperCase()}${b.kind.slice(1)} workflow`,
      state,
      dot: pending
        ? '#f2c94c'
        : state === 'Failed'
          ? '#eb8c7f'
          : state === 'On hold'
            ? '#9aa0b8'
            : '#6fcf97',
      tone: pending ? '#f2c94c' : state === 'Failed' ? '#eb8c7f' : '#cfd3e5',
    };
  };
  const rows = [
    ...b.rounds.map((r, i) =>
      row(`r${i}`, `${r.options.length} options${i ? `: ${r.note}` : ''}`, r.options, i),
    ),
    ...b.views.map((v) => row(`v${v.name}`, `${v.name} view`, [v], null)),
  ];
  // A round whose unused options were cleaned up has nothing left to show.
  return rows.filter((_, i) => b.rounds[i]?.options.length !== 0).reverse();
}

function Picture({ p, label }: { p: BuildPicture; label: string }) {
  return (
    <span className="relative block aspect-video w-full overflow-hidden rounded-lg bg-[#262837]">
      {/* contain, not cover: wide sheets like the Turnaround or the 3-face Bust would be cropped. */}
      {p.url && (
        <Pic src={p.url} side={1280} alt={label} className="block h-full w-full object-contain" />
      )}
      {p.status === 'failed' && (
        <span className="absolute inset-0 flex items-center justify-center p-3 text-center text-[13px] text-warn">
          {p.error}
        </span>
      )}
      {(p.status === 'waiting' || p.status === 'held') && (
        <span className="absolute inset-0 flex items-center justify-center p-3 text-center text-[13px] text-muted">
          {p.waiting_for ?? 'Waiting for a pod'}
        </span>
      )}
      {p.status === 'making' && (
        <span className="absolute inset-x-0 bottom-0 block h-[3px] overflow-hidden bg-surface">
          <span className="block h-full w-[30%] animate-[sweep_1.8s_ease-in-out_infinite] bg-accent motion-reduce:w-full motion-reduce:animate-none" />
        </span>
      )}
    </span>
  );
}

/** Adds an extra view: made now once a look is approved, else held until one is. */
function AddView({ b, set }: { b: AssetBuild; set: (x: AssetBuild) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [ask, setAsk] = useState('');
  const add = useMutation({
    mutationFn: () => api.addView(b.id, { name: name.trim(), ask: ask.trim() }),
    onSuccess: (x) => {
      set(x);
      setName('');
      setAsk('');
      setOpen(false);
    },
  });
  if (!open)
    return (
      <div>
        <button type="button" className={btnLink} onClick={() => setOpen(true)}>
          Add a view
        </button>
      </div>
    );
  return (
    <form
      className="flex flex-col gap-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && ask.trim()) add.mutate();
      }}
    >
      <div className="flex flex-wrap gap-2.5">
        <label className="flex flex-[1_1_160px] flex-col gap-1.5 text-[13px] text-muted">
          View name
          <input
            className={input}
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            placeholder="Hood down"
          />
        </label>
        <label className="flex flex-[3_1_280px] flex-col gap-1.5 text-[13px] text-muted">
          What the camera shows
          <input
            className={input}
            value={ask}
            maxLength={1000}
            onChange={(e) => setAsk(e.target.value)}
            placeholder="A close-up of the face with the hood pushed back"
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          className={btnQuiet}
          disabled={!name.trim() || !ask.trim() || add.isPending}
        >
          {b.look ? 'Make this view' : 'Add it on hold'}
        </button>
        <button type="button" className={btnLink} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      <ErrorText error={add.error} />
    </form>
  );
}

/**
 * The views lined up while the options render. They wait on hold and go to the pods the
 * moment a look is approved, with any note asked for here.
 */
function HeldViews({ b, set }: { b: AssetBuild; set: (x: AssetBuild) => void }) {
  const hold = useMutation({
    mutationFn: (on: boolean) => api.patchBuild(b.id, { hold_views: on }),
    onSuccess: set,
  });
  const note = useMutation({
    mutationFn: (a: { name: string; note: string }) => api.retryView(b.id, a.name, a.note),
    onSuccess: (x) => {
      set(x);
      setEditing(null);
    },
  });
  const remove = useMutation({
    mutationFn: (name: string) => api.removeView(b.id, name),
    onSuccess: set,
  });
  const reset = useMutation({ mutationFn: () => api.resetViews(b.id), onSuccess: set });
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState('');
  /** Older builds made several sheet views in one job; those still share a note. */
  const sheet = (v: AssetBuild['views'][number]) => {
    const same = b.views.filter((x) => x.job_id === v.job_id && !x.extra);
    return same.length > 1 ? same.map((x) => x.name).join(' and ') : '';
  };
  return (
    <section
      aria-label="Next, once you approve a look"
      className="flex flex-col gap-3 rounded-lg border border-line px-4 py-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 className="m-0 text-[15px] font-medium">Next, once you approve a look</h2>
        <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={b.hold_views}
            disabled={hold.isPending}
            onChange={(e) => hold.mutate(e.target.checked)}
            className="h-[18px] w-[18px] accent-accent"
          />
          Line up the views now
        </label>
      </div>
      {b.views.length ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {b.views.map((v) => (
            <li
              key={v.name}
              className="flex flex-col gap-1.5 border-b border-line py-2 last:border-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 flex-col">
                  <span className="text-[15px]">
                    {v.name}
                    {v.extra && <span className="ml-2 text-[13px] text-faint">extra</span>}
                  </span>
                  <span className="text-[13px] text-muted">
                    {v.status === 'held'
                      ? v.note
                        ? `On hold. Change${sheet(v) ? ` for the ${sheet(v)} sheet` : ''}: ${v.note}`
                        : 'On hold'
                      : 'Dropped from the queue. Add a note to line it up again.'}
                  </span>
                </span>
                {editing !== v.name && (
                  <span className="flex items-center gap-1.5">
                    <button
                      type="button"
                      className={btnLink}
                      onClick={() => {
                        setEditing(v.name);
                        setText(v.note);
                      }}
                    >
                      {v.note ? 'Change the note' : 'Add a note'}
                    </button>
                    <button
                      type="button"
                      className={btnLink}
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(v.name)}
                    >
                      Remove
                    </button>
                  </span>
                )}
              </div>
              {editing === v.name && (
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    note.mutate({ name: v.name, note: text.trim() });
                  }}
                >
                  <input
                    className={`${input} flex-[1_1_240px]`}
                    value={text}
                    maxLength={1000}
                    onChange={(e) => setText(e.target.value)}
                    aria-label={`What to change in the ${v.name} view`}
                    placeholder="What to change in this view"
                  />
                  <button type="submit" className={btnQuiet} disabled={note.isPending}>
                    Keep it
                  </button>
                  <button type="button" className={btnLink} onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0 text-[13px] text-muted">
          {b.hold_views
            ? 'The views line up here as soon as the options start rendering.'
            : 'Views are made after you approve a look.'}
        </p>
      )}
      {b.views_changed && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={btnQuiet}
            disabled={reset.isPending}
            onClick={() => reset.mutate()}
          >
            Reset to the standard views
          </button>
          <span className="text-[13px] text-muted">
            Back to the usual views: extras go, notes clear, any missing view is added.
          </span>
        </div>
      )}
      <AddView b={b} set={set} />
      <ErrorText error={hold.error ?? note.error ?? remove.error ?? reset.error} />
    </section>
  );
}

function Builder({
  b,
  projectName,
  initialDraft,
  onKind,
  onNew,
  starting,
  from,
  others,
}: {
  b: AssetBuild;
  projectName?: string;
  initialDraft: string;
  onKind: (k: BuildKind) => void;
  onNew: () => void;
  starting: boolean;
  from?: 'direct';
  /** Other builds in this project, to point to Chats. */
  others: number;
}) {
  const qc = useQueryClient();
  const set = (x: AssetBuild) => qc.setQueryData(['build', b.id], x);
  const debug = useQuery({ queryKey: ['llm'], queryFn: api.llmSettings }).data?.debug;
  const [draft, setDraft] = useState(initialDraft);
  const [round, setRound] = useState(Math.max(0, b.rounds.length - 1));
  const [pick, setPick] = useState<string | null>(null);
  const [name, setName] = useState(b.name);
  const [words, setWords] = useState(b.exact_words);
  const [also, setAlso] = useState(true);
  const [picking, setPicking] = useState(false);
  const navigate = useNavigate();
  const chat = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<'chat' | 'queue'>('chat');
  const queue = queueOf(b);
  const pendingCount = queue.filter((q) => q.pending).length;
  const failedCount = queue.filter((q) => q.failed).length;
  /** The option number picked in a round, or 0. */
  const pickIn = (r: number) =>
    (b.rounds[r]?.options.findIndex((o) => o.job_id === pick) ?? -1) + 1;
  // A queued render opens the chat message that sent it.
  const openInChat = (r: number | null) => {
    setTab('chat');
    if (r !== null) setRound(r);
    requestAnimationFrame(() => {
      const el = chat.current;
      if (!el) return;
      const at = r === null ? null : el.querySelector<HTMLElement>(`[data-round="${r}"]`);
      el.scrollTop = at ? at.offsetTop - el.offsetTop - 12 : el.scrollHeight;
    });
  };
  // Follow the newest round, and words the Director sets, as they arrive.
  const [seen, setSeen] = useState({ rounds: b.rounds.length, words: b.exact_words });
  if (seen.rounds !== b.rounds.length || seen.words !== b.exact_words) {
    setSeen({ rounds: b.rounds.length, words: b.exact_words });
    if (seen.rounds !== b.rounds.length) setRound(Math.max(0, b.rounds.length - 1));
    if (seen.words !== b.exact_words) setWords(b.exact_words);
  }
  useEffect(() => {
    if (chat.current) chat.current.scrollTop = chat.current.scrollHeight;
  }, [b.chat.length]);

  const say = useMutation({
    mutationFn: (m: { text: string; attachments: Attachment[] }) =>
      api.buildMessage(b.id, m.text, m.attachments),
    onSuccess: set,
  });
  const patch = useMutation({
    mutationFn: (body: { name?: string; exact_words?: string }) => api.patchBuild(b.id, body),
    onSuccess: set,
  });
  const look = useMutation({
    mutationFn: (job: string) => api.acceptLook(b.id, job),
    onSuccess: set,
  });
  const drop = useMutation({
    mutationFn: async (fresh: boolean) => {
      const r = await api.dropLook(b.id);
      return fresh ? api.resetViews(b.id) : r;
    },
    onSuccess: set,
  });
  const reset = useMutation({ mutationFn: () => api.resetViews(b.id), onSuccess: set });
  const removeView = useMutation({
    mutationFn: (name: string) => api.removeView(b.id, name),
    onSuccess: set,
  });
  const view = useMutation({
    mutationFn: (a: { name: string; retry?: boolean }) =>
      a.retry ? api.retryView(b.id, a.name) : api.acceptView(b.id, a.name),
    onSuccess: set,
  });
  const save = useMutation({
    mutationFn: async () => {
      if (name !== b.name || words !== b.exact_words)
        await api.patchBuild(b.id, { name, exact_words: words });
      return api.saveBuild(b.id, also);
    },
    onSuccess: (r) => {
      set(r.build);
      void qc.invalidateQueries({ queryKey: ['library'] });
      void qc.invalidateQueries({ queryKey: ['project'] });
    },
  });

  const files = useAttachments();
  const canSend =
    !say.isPending && !files.uploading && (!!draft.trim() || files.attachments.length > 0);
  const send = (t: string) => {
    const attachments = files.attachments;
    const text = t.trim() || (attachments.length ? 'Here are the attached files.' : '');
    if (!text || say.isPending || files.uploading) return;
    setDraft('');
    files.clear();
    say.mutate({ text, attachments });
  };
  const chatWidth = useCurrent((s) => s.chatWidth);
  const what = b.kind;
  const cur = b.rounds[round];
  // Views are optional: remove any you don't want, and save with the rest (or none).
  const allOk = !!b.look && b.views.every((v) => v.accepted);
  const left = b.views.filter((v) => v.status === 'ready' && !v.accepted).length;
  const named = !!name.trim();
  const saved = !!b.saved_asset_id;
  const step = allOk
    ? 'All views accepted. Name it and save it.'
    : b.look
      ? 'Accept each view. The Director makes any of them again if you ask.'
      : making(b)
        ? b.views.length
          ? 'Making options. Meanwhile the views are lined up below; add notes or extra views now.'
          : 'Making options. They show together when they’re done.'
        : b.rounds.length
          ? 'Pick the closest one, then accept it or keep talking.'
          : 'Nothing is made until you describe it.';

  return (
    <>
      <section
        aria-label="Director chat"
        style={{ '--chat-w': `${chatWidth}px` } as React.CSSProperties}
        className="relative flex max-w-full min-w-0 flex-[1_1_380px] flex-col border-r border-line bg-[#1b1d2c] xl:flex-[0_0_var(--chat-w)]"
      >
        <ChatResizer />
        <div className="flex min-h-[68px] items-center justify-between gap-3 border-b border-line px-5 py-3">
          <h2 className="m-0 text-[15px] font-medium">Director</h2>
          <div
            role="group"
            aria-label="Director panel"
            className="flex rounded-[10px] bg-[#232532] p-[3px]"
          >
            {(
              [
                ['chat', 'Chat'],
                ['queue', pendingCount ? `Queue, ${pendingCount}` : 'Queue'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={tab === k}
                onClick={() => setTab(k)}
                className={`inline-flex min-h-[38px] items-center gap-[7px] rounded-lg px-3.5 text-[13px] font-medium ${tab === k ? 'bg-[#423a6a] text-ink' : 'text-muted'}`}
              >
                {k === 'queue' && pendingCount > 0 && (
                  <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#f2c94c]" />
                )}
                {label}
              </button>
            ))}
          </div>
        </div>
        {tab === 'queue' && (
          <div className="flex min-h-[360px] flex-[1_1_0] flex-col gap-1 overflow-y-auto px-5 pt-4 pb-5">
            <p aria-live="polite" className="m-0 mb-2 text-[13px] text-muted">
              {queue.length
                ? `${pendingCount ? `${pendingCount} rendering or waiting, ` : ''}${queue.length - pendingCount - failedCount} done${failedCount ? `, ${failedCount} failed` : ''}. Newest first.`
                : ''}
            </p>
            {queue.map((q) => (
              <button
                key={q.key}
                type="button"
                onClick={() => openInChat(q.round)}
                className="flex min-h-14 items-center gap-3 border-b border-[rgba(233,233,237,0.1)] py-1.5 text-left"
              >
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 flex-none rounded-full"
                  style={{ background: q.dot }}
                />
                <span className="min-w-0 flex-1 text-sm leading-snug">
                  {q.name}
                  <br />
                  <span className="text-[13px] text-muted">{q.sub}</span>
                </span>
                <span className="flex-none text-[13px]" style={{ color: q.tone }}>
                  {q.state}
                </span>
              </button>
            ))}
            {!queue.length && (
              <p className="m-0 text-sm text-muted">
                Nothing queued yet. Describe what you want in the chat and the Director sends it to
                a pod.
              </p>
            )}
            {queue.length > 0 && (
              <Link
                to="/render"
                search={{ view: 'queue', type: b.kind }}
                className="mt-3 text-[13px]"
              >
                See every job in Render, Queue
              </Link>
            )}
          </div>
        )}
        <div
          ref={chat}
          aria-live="polite"
          hidden={tab !== 'chat'}
          className="flex min-h-[360px] flex-[1_1_0] flex-col gap-5 overflow-y-auto p-5"
        >
          {b.chat.map((m, i) =>
            m.you ? (
              <div key={i} className="flex flex-col gap-1.5">
                <p className="m-0 max-w-[88%] self-end rounded-[14px_14px_4px_14px] bg-[#423a6a] px-3.5 py-2.5 [overflow-wrap:anywhere]">
                  {m.text}
                </p>
                <SentAttachments files={m.attachments ?? []} />
              </div>
            ) : m.round !== undefined ? (
              <div
                key={i}
                data-round={m.round}
                className={`flex flex-col gap-2.5 rounded-lg border bg-[#232532] p-3 ${round === m.round ? 'border-accent-strong' : 'border-line'}`}
              >
                <div className="grid grid-cols-4 gap-1.5">
                  {b.rounds[m.round]?.options.map((o, j) => (
                    <button
                      key={o.job_id}
                      type="button"
                      aria-pressed={pick === o.job_id}
                      aria-label={`Option ${j + 1} of round ${m.round! + 1}`}
                      onClick={() => {
                        setRound(m.round!);
                        if (o.status === 'ready' && !b.look) setPick(o.job_id);
                      }}
                      className={`block h-12 overflow-hidden rounded bg-[#262837] ${pick === o.job_id ? RING : ''}`}
                    >
                      {o.url && <Pic src={o.url} alt="" className="h-full w-full object-cover" />}
                    </button>
                  ))}
                </div>
                {m.round === b.rounds.length - 1 && !b.look && (
                  <div>
                    <button
                      type="button"
                      className={btnQuiet}
                      disabled={!pickIn(m.round) || look.isPending}
                      onClick={() => pick && look.mutate(pick)}
                    >
                      {pickIn(m.round)
                        ? `Accept option ${pickIn(m.round)}`
                        : 'Pick an option first'}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <Markdown key={i} text={m.text} />
            ),
          )}
          {say.isPending && <p className="m-0 text-muted">Thinking…</p>}
          {debug && !say.isPending && b.chat.some((m) => m.you) && (
            <DebugPrompts key={b.chat.length} buildId={b.id} />
          )}
          <ErrorText error={say.error} />
        </div>
        <div className="flex flex-col gap-2.5 border-t border-line px-5 pt-3.5 pb-5">
          <div
            {...dropProps(files)}
            className="flex flex-col gap-1 rounded-[14px] border border-[#75798c] bg-ground px-3.5 pt-3 pb-2"
          >
            <label htmlFor="say" className="text-[13px] text-muted">
              {b.look
                ? 'About the views'
                : b.rounds.length
                  ? 'About these options'
                  : `About this ${what}`}
            </label>
            <textarea
              id="say"
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  send(draft);
                }
              }}
              placeholder={b.rounds.length ? 'Say what to change' : HINT[b.kind]}
              className="w-full resize-none border-0 bg-transparent p-0 text-[15px] leading-normal text-ink"
            />
            <PendingAttachments state={files} />
            <div className="flex items-center justify-between gap-2">
              <AttachButton state={files} disabled={say.isPending} />
              <button
                type="button"
                className={btnPrimary}
                disabled={!canSend}
                onClick={() => send(draft)}
              >
                Send
              </button>
            </div>
          </div>
        </div>
      </section>

      <section
        aria-label="Pictures"
        className="flex min-w-0 flex-[999_1_560px] flex-col gap-4.5 px-6 pt-5 pb-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <h1 className="m-0 text-2xl font-medium tracking-tight">{name || `New ${what}`}</h1>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={btnLink}
              disabled={starting || blankBuild(b)}
              onClick={onNew}
            >
              New build
            </button>
            <div role="group" aria-label="What are you building?" className="flex gap-2">
              {KINDS.map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={k === b.kind}
                  disabled={
                    starting || (k !== b.kind && (b.rounds.length > 0 || !!b.edit_asset_id))
                  }
                  onClick={() => k !== b.kind && onKind(k)}
                  className={`min-h-11 rounded-lg border px-3.5 text-sm disabled:opacity-45 ${k === b.kind ? 'border-accent-strong bg-[#423a6a]' : 'border-line'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <p aria-live="polite" className="m-0 text-[#cfd3e5]">
          {step}
        </p>
        {!b.rounds.length && (
          <div className="flex min-h-[360px] flex-1 flex-col items-center justify-center gap-4 rounded-lg bg-[#1b1d2c] p-8">
            <p className="m-0 max-w-[420px] text-center text-[17px] text-[#cfd3e5]">
              Describe the {what} in the chat. Four options show up here.
            </p>
            {from === 'direct' && b.project_id && !b.edit_asset_id && !b.saved_asset_id && (
              <button type="button" className={btnQuiet} onClick={() => setPicking(true)}>
                Use one from the library instead
              </button>
            )}
            {picking && b.project_id && (
              <UseFromLibrary
                projectId={b.project_id}
                kind={b.kind}
                name={b.name}
                about={initialDraft}
                onClose={() => setPicking(false)}
                onUsed={() => {
                  // Nothing was made here, so don't leave an empty build behind in Chats.
                  if (blankBuild(b))
                    void api
                      .deleteConversation(`build:${b.id}`)
                      .catch(() => {})
                      .then(() => {
                        void qc.invalidateQueries({ queryKey: ['builds'] });
                        void qc.invalidateQueries({ queryKey: ['conversations'] });
                      });
                  void navigate({ to: '/direct' });
                }}
              />
            )}
            {others > 0 && (
              <Link to="/chats" search={{ kind: what }} className="text-[15px]">
                Your other builds are in Chats
              </Link>
            )}
          </div>
        )}
        {cur && !b.look && (
          <>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-4">
              {cur.options.map((o, i) => (
                <button
                  key={o.job_id}
                  type="button"
                  aria-pressed={pick === o.job_id}
                  aria-label={`Option ${i + 1}`}
                  disabled={o.status !== 'ready'}
                  onClick={() => setPick(o.job_id)}
                  className={`flex flex-col gap-2 rounded-lg text-left ${pick === o.job_id ? RING : ''}`}
                >
                  <Picture p={o} label="" />
                  <span className="text-sm">Option {i + 1}</span>
                </button>
              ))}
            </div>
            <div>
              <button
                type="button"
                className={btnPrimary}
                disabled={!pick || !cur.options.some((o) => o.job_id === pick) || look.isPending}
                onClick={() => pick && look.mutate(pick)}
              >
                {pick && cur.options.some((o) => o.job_id === pick)
                  ? `Accept option ${cur.options.findIndex((o) => o.job_id === pick) + 1}`
                  : 'Pick an option first'}
              </button>
            </div>
            <HeldViews b={b} set={set} />
          </>
        )}
        {b.look && (
          <>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-x-4 gap-y-5">
              {b.views.map((v) => (
                <div key={v.name} className="flex flex-col gap-2">
                  <Picture p={v} label={v.name} />
                  <div className="flex min-h-11 items-center justify-between gap-2">
                    <span className="flex min-w-0 flex-col">
                      <span>{v.name}</span>
                      {v.note && (
                        <span className="truncate text-[13px] text-muted" title={v.note}>
                          {v.note}
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-1.5">
                      {v.status === 'making' && (
                        <span className="text-sm text-muted">Making it</span>
                      )}
                      {v.status === 'waiting' && (
                        <Link
                          to="/render"
                          search={{ view: 'queue', group: 'waiting' }}
                          className="text-sm text-muted"
                        >
                          Waiting for a pod
                        </Link>
                      )}
                      {v.accepted && <span className="text-sm text-accent">Accepted</span>}
                      {!saved && (
                        <button
                          type="button"
                          className={btnLink}
                          disabled={removeView.isPending}
                          onClick={() => removeView.mutate(v.name)}
                        >
                          Remove
                        </button>
                      )}
                      {!v.accepted && v.status !== 'making' && v.status !== 'waiting' && (
                        <>
                          <button
                            type="button"
                            className={btnLink}
                            onClick={() => view.mutate({ name: v.name, retry: true })}
                          >
                            Try again
                          </button>
                          {v.status === 'ready' && (
                            <button
                              type="button"
                              className={btnQuiet}
                              onClick={() => view.mutate({ name: v.name })}
                            >
                              Accept
                            </button>
                          )}
                        </>
                      )}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={btnPrimary}
                disabled={!left}
                onClick={() => view.mutate({ name: 'all' })}
              >
                {allOk ? 'All accepted' : left ? `Accept all ${left}` : 'Waiting for the views'}
              </button>
              <button
                type="button"
                className={btnLink}
                disabled={saved || drop.isPending}
                onClick={() => drop.mutate(false)}
              >
                Pick a different look
              </button>
              {b.views_changed && (
                <>
                  <button
                    type="button"
                    className={btnLink}
                    disabled={reset.isPending}
                    onClick={() => reset.mutate()}
                  >
                    Reset to the standard views
                  </button>
                  <button
                    type="button"
                    className={btnLink}
                    disabled={drop.isPending}
                    onClick={() => drop.mutate(true)}
                  >
                    Pick a different look, standard views only
                  </button>
                </>
              )}
            </div>
            {!saved && <AddView b={b} set={set} />}
          </>
        )}
        <ErrorText
          error={look.error ?? view.error ?? drop.error ?? removeView.error ?? reset.error}
        />
        {b.rounds.length > 0 && (
          <div className="mt-auto flex flex-col gap-2.5 border-t border-line pt-4">
            <h2 className="m-0 text-[15px] font-medium">Everything tried so far</h2>
            <div className="flex gap-5 overflow-x-auto p-1 pb-2">
              {b.rounds.map((r, i) => (
                <button
                  key={i}
                  type="button"
                  aria-pressed={i === round}
                  onClick={() => !b.look && setRound(i)}
                  className="flex w-[252px] flex-none flex-col gap-1.5 text-left"
                >
                  <span
                    className={`grid w-full grid-cols-4 gap-0.5 rounded ${i === round ? RING : ''}`}
                  >
                    {r.options.map((o) => (
                      <span key={o.job_id} className="block h-11 overflow-hidden bg-[#262837]">
                        {o.url && <Pic src={o.url} alt="" className="h-full w-full object-cover" />}
                      </span>
                    ))}
                  </span>
                  <span className="w-full truncate text-[13px] text-muted">{r.note}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      <aside
        aria-label="Details"
        className="flex min-w-0 flex-[1_1_300px] flex-col gap-4.5 border-l border-line bg-[#1b1d2c] px-6 pt-5 pb-6"
      >
        <label className="flex flex-col gap-1.5 text-[13px] text-muted">
          Name
          <input
            className={input}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => name !== b.name && patch.mutate({ name })}
            placeholder="What you call it in the script"
          />
        </label>
        <label className="flex flex-col gap-1.5 text-[13px] text-muted">
          Exact words used in every prompt
          <textarea
            rows={6}
            value={words}
            onChange={(e) => setWords(e.target.value)}
            onBlur={() => words !== b.exact_words && patch.mutate({ exact_words: words })}
            placeholder="Filled in from the chat. Edit it any time."
            className="w-full resize-y rounded-lg border border-[#75798c] bg-ground px-3.5 py-3 text-[15px] leading-normal text-ink"
          />
        </label>
        <div className="flex flex-col gap-2.5">
          <h2 className="m-0 text-[15px] font-medium">Before it’s saved</h2>
          {(
            [
              [!!b.look, 'Accept a look'],
              [
                allOk,
                b.look && !b.views.length
                  ? 'No views kept'
                  : `Accept its ${b.views.length || BUILD_VIEWS[b.kind].length} views`,
              ],
              [named, 'Give it a name'],
            ] as const
          ).map(([ok, text]) => (
            <div key={text} className={`flex gap-2.5 text-sm ${ok ? 'text-accent' : 'text-muted'}`}>
              <span aria-hidden="true">{ok ? '✓' : '○'}</span>
              <span>{text}</span>
            </div>
          ))}
        </div>
        {b.project_id && (
          <label className="flex min-h-11 cursor-pointer items-center gap-3">
            <input
              type="checkbox"
              checked={also}
              onChange={() => setAlso((x) => !x)}
              className="h-[18px] w-[18px] accent-accent"
            />
            Also add it to {projectName ?? 'this project'}
          </label>
        )}
        <div className="mt-auto flex flex-col gap-2.5">
          {saved ? (
            <>
              <p role="status" className="m-0">
                {b.edit_asset_id
                  ? `${name} has a new version. Finished takes keep the version they were made with.`
                  : `${name} is in the library${also && b.project_id ? ` and in ${projectName}` : ''}.`}
              </p>
              <Link to="/library" className={btnPrimary}>
                Open the library
              </Link>
              {from === 'direct' && (
                <Link to="/direct" className={btnQuiet}>
                  Back to Direct
                </Link>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className={btnPrimary}
                disabled={!(allOk && named) || save.isPending}
                onClick={() => save.mutate()}
              >
                {b.edit_asset_id ? 'Save as a new version' : 'Save to the library'}
              </button>
              <p className="m-0 text-[13px] text-muted">Every project can use it from there.</p>
            </>
          )}
          <ErrorText error={save.error ?? patch.error} />
        </div>
      </aside>
    </>
  );
}
