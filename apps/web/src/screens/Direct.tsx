import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import {
  FILM_FPS,
  STYLE_LABEL,
  ShotStyle,
  assetNamed,
  refLabel,
  joinPromptSections,
  modelLabel,
  modelsFor,
  neededAssets,
  samePrompt,
  wrongPlaces,
  type ChatEvent,
  type ChatStep,
  type AssetNeed,
  type Attachment,
  type ChatTurn,
  type ProjectAsset,
  type ShotMaterialsBody,
  type ProjectDetail,
  type Proposal,
  type Shot,
} from '@studio/shared';
import { api, streamChat } from '../api';
import { useCurrent } from '../state';
import { ShotFixes } from '../components/ShotFixes';
import { SceneReady } from '../components/SceneReady';
import { CardsPanel } from '../components/CardsPanel';
import { BlockoutPanel } from '../components/BlockoutPanel';
import {
  BoardLink,
  StoryboardCard,
  StoryboardInUse,
  boardDone,
  promptFrom,
  useStoryboards,
} from '../components/Storyboard';
import { ChatResizer } from '../components/ChatResizer';
import { Markdown } from '../components/Markdown';
import { AddShotDialog } from '../components/AddShotDialog';
import { JoinMark } from '../components/JoinMark';
import { JoinSteps } from '../components/JoinSteps';
import { JoinTimeline, type Playing } from '../components/JoinTimeline';
import { RenderPlan, RenderProgress } from '../components/RenderProgress';
import { ShotSeams, Sweep } from '../components/ShotSeams';
import { DeleteShotDialog } from '../components/DeleteShotDialog';
import { UseFromLibrary } from '../components/UseFromLibrary';
import { PromptSections } from '../components/PromptSections';
import { DebugPrompts } from '../components/DebugPrompts';
import {
  AttachButton,
  PendingAttachments,
  SentAttachments,
  dropProps,
  useAttachments,
} from '../components/Attachments';
import {
  Chip,
  ErrorText,
  VoiceIcon,
  btnLink,
  btnPrimary,
  btnQuiet,
  byPart,
} from '../components/ui';
import { Pic } from '../components/Pic';
import { PageSpinner } from '../components/Spinner';
import { Thinking } from '../components/Thinking';
import { useExperimental } from '../components/experimental';

const MAX_PICTURES = 9;
const MAX_VOICES = 3;

/** The turn being streamed, shown under the saved ones until it ends. */
type Live = {
  /** Known once the Director starts on it. */
  turnId?: string;
  user: string;
  files: ChatTurn['attachments'];
  reply: string;
  steps: ChatStep[];
  proposals: Proposal[];
};

export function DirectScreen() {
  const { projectId, shotByProject, setShot, chatByProject, setChat } = useCurrent();
  // Opened from Chats or the Queue on one shot.
  const ask = useSearch({ strict: false });
  useEffect(() => {
    if (projectId && ask.shot) setShot(projectId, ask.shot);
    // A link to a shot opens that shot's chat, unless it names the other one.
    const chat = ask.chat ?? (ask.shot ? 'shot' : undefined);
    if (projectId && chat) setChat(projectId, chat);
  }, [projectId, ask.shot, ask.chat, setShot, setChat]);
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.project(projectId!),
    enabled: !!projectId,
    retry: false,
  });
  if (!projectId || project.isError)
    return (
      <main className="mx-auto flex max-w-xl flex-col gap-3 px-6 pt-16 text-center">
        <h1 className="m-0 text-2xl font-medium">Open a project first</h1>
        <p className="m-0 text-muted">
          The Director works on one project at a time. <Link to="/">Choose a project</Link>.
        </p>
      </main>
    );
  if (!project.data) return <PageSpinner label="Opening the project" />;
  const d = project.data;
  const shot = d.shots.find((s) => s.id === shotByProject[projectId]) ?? d.shots[0];
  // With no shots there is only Whole film. Otherwise the shot on screen brings its own chat.
  const film = !shot || chatByProject[projectId] === 'film';
  return (
    <main className="flex min-h-0 flex-1 flex-wrap xl:h-[calc(100dvh-56px)] xl:flex-none xl:flex-nowrap xl:overflow-hidden">
      <Chat
        key={`${projectId}:${film ? 'film' : shot.id}`}
        detail={d}
        shot={shot}
        film={film}
        onChat={(c) => setChat(projectId, c)}
      />
      <section aria-label="Shot" className="flex min-h-0 min-w-0 flex-[999_1_620px] flex-col">
        {/* relative keeps the visually hidden labels inside it, or they stretch the whole page. */}
        <div className="relative flex min-h-0 flex-1 flex-col xl:overflow-y-auto">
          {shot ? (
            <ShotPane
              key={shot.id}
              detail={d}
              shot={shot}
              onPick={(id) => setShot(projectId, id)}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center p-8">
              <p className="m-0 max-w-md text-center text-[17px] text-muted">
                No shots yet. Ask the Director to break the story into shots.
              </p>
            </div>
          )}
        </div>
        <Strip detail={d} current={shot?.id} onPick={(id) => setShot(projectId, id)} />
      </section>
    </main>
  );
}

const tokens = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);
const runtime = (s: number) =>
  s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.round(s)} s`;

// ---------- Chat ----------

const BOARD_FIRST = 'Make a storyboard first';
const NEW_BOARD = 'Make a storyboard';
const OPEN_BOARD = 'Open the storyboard';
const PROMPT_DIRECTLY = 'Write the prompt directly';
const PROMPT_FROM_BOARD = 'Write the prompt from the storyboard';

/** Messages typed but not sent, by chat, so looking at another shot doesn't lose them. */
const drafts = new Map<string, string>();

/** Chats that started fresh where the shot's saved prompt was opened again, by chat. */
const promptOpened = new Set<string>();

function Chat({
  detail,
  shot,
  film,
  onChat,
}: {
  detail: ProjectDetail;
  shot?: Shot;
  /** True for the Whole film chat, false for the shot's own. */
  film: boolean;
  onChat: (chat: 'film' | 'shot') => void;
}) {
  const pid = detail.project.id;
  /** The shot whose own chat this is. */
  const own = film ? undefined : shot?.id;
  const draftKey = `${pid}:${own ?? 'film'}`;
  const qc = useQueryClient();
  // Before the query: with a saved answer at hand, it asks for its interval straight away.
  const [live, setLive] = useState<Live | null>(null);
  const history = useQuery({
    queryKey: ['chat', pid, own ?? 'film'],
    queryFn: () => api.chatHistory(pid, own),
    // Answering in another chat, or here without us hearing it: look again until it is free.
    refetchInterval: (q) =>
      q.state.data?.busy_in || (q.state.data?.running && !live) ? 2000 : false,
  });
  const llm = useQuery({ queryKey: ['llm'], queryFn: api.llmSettings });
  const [draft, setDraftState] = useState(() => drafts.get(draftKey) ?? '');
  const setDraft = (t: string) => {
    drafts.set(draftKey, t);
    setDraftState(t);
  };
  const [error, setError] = useState<unknown>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const chatWidth = useCurrent((s) => s.chatWidth);
  const have = detail.assets;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['chat', pid] });
    void qc.invalidateQueries({ queryKey: ['project', pid] });
  };
  const onEvent = (e: ChatEvent) => {
    setLive((l) => {
      if (!l) return l;
      if (e.type === 'turn') return { ...l, turnId: e.turn_id };
      if (e.type === 'text') return { ...l, reply: l.reply + e.text };
      if (e.type === 'step') return { ...l, steps: [...l.steps, e.step] };
      if (e.type === 'proposal') return { ...l, proposals: [...l.proposals, e.proposal] };
      return l;
    });
    if (e.type === 'shots_changed') void qc.invalidateQueries({ queryKey: ['project', pid] });
    if (e.type === 'error') setError(new Error(e.message));
  };
  const run = async (
    body: { text: string; shot_id?: string; attachments?: Attachment[] } | null,
    user: string,
    files: ChatTurn['attachments'] = [],
  ) => {
    setError(null);
    setLive({ user, files, reply: '', steps: [], proposals: [] });
    try {
      await streamChat(pid, own, body, onEvent);
    } catch (e) {
      setError(e);
    } finally {
      setLive(null);
      refresh();
    }
  };
  // Pick up a turn that was running when this page opened.
  const reattached = useRef(false);
  useEffect(() => {
    if (history.data?.running && !live && !reattached.current) {
      reattached.current = true;
      void run(null, '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history.data?.running]);
  // Opened on one turn (from Chats): show it once, then follow new messages as usual.
  const turnAsked = useSearch({ strict: false }).turn;
  const shown = useRef<string | undefined>(undefined);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const t =
      turnAsked && shown.current !== turnAsked
        ? el.querySelector<HTMLElement>(`[data-turn="${CSS.escape(turnAsked)}"]`)
        : null;
    if (t) {
      shown.current = turnAsked;
      el.scrollTop = t.offsetTop - el.offsetTop - 12;
    } else el.scrollTop = el.scrollHeight;
  }, [history.data, live, turnAsked]);

  /** For a card that loads after the chat has scrolled to its end. */
  const toEnd = () => {
    const el = scroller.current;
    // A link to one message stays on that message.
    if (el && !turnAsked) el.scrollTop = el.scrollHeight;
  };

  // Starting fresh folds away everything before it; a link to one of those turns opens them.
  const turns = history.data?.turns ?? [];
  const freshAt = turns.findIndex((t) => t.turn_id === history.data?.fresh_after);
  const earlier = turns.slice(0, freshAt + 1);
  const current = turns.slice(freshAt + 1);
  const [showEarlier, setShowEarlier] = useState<boolean | null>(null);
  const earlierOpen = showEarlier ?? earlier.some((t) => t.turn_id === turnAsked);
  // The turn being answered is saved as it goes, so it is in the history too. Shown only once, at
  // the end, or accepting a card halfway would leave a second copy of it.
  const saved = live && turns.find((t) => t.turn_id === live.turnId);
  // A card decided on while the Director is still going is only marked so in the history.
  const liveProposals = (live?.proposals ?? []).map(
    (p) => (saved && saved.proposals.find((x) => x.id === p.id && x.status !== 'pending')) || p,
  );
  const visible = (earlierOpen ? turns : current).filter((t) => t !== saved);
  const [promptOpen, setPromptOpen] = useState(() => promptOpened.has(draftKey));
  const openPrompt = () => {
    promptOpened.add(draftKey);
    setPromptOpen(true);
  };
  /** The saved prompt is from before the fresh start, and nothing here has touched it since. */
  const promptFolded =
    earlier.length > 0 &&
    !promptOpen &&
    !current.some((t) => t.proposals.some((p) => p.kind === 'set_prompt'));

  /** The newest scene check in this chat; an older one would say the same again. */
  const checked = visible.findLast((t) => t.steps.some((s) => s.checked));
  /** Shots with a prompt from the Director still waiting for a yes or no. */
  const awaiting = new Set(
    [...visible.flatMap((t) => t.proposals), ...liveProposals]
      .filter((p) => p.kind === 'set_prompt' && p.status === 'pending')
      .map((p) => p.shot_id),
  );
  const setShot = useCurrent((s) => s.setShot);
  const openShot = (id: string) => {
    // Asked for by name, so it shows even if that chat started fresh.
    promptOpened.add(`${pid}:${id}`);
    setShot(pid, id);
    onChat('shot');
  };
  const files = useAttachments();
  const busyIn = live ? null : (history.data?.busy_in ?? null);
  /** The Director is answering here, even if this page has yet to pick the answer up. */
  const thinking = !!live || !!history.data?.running;
  const canSend =
    !thinking &&
    !history.isPending &&
    !busyIn &&
    !files.uploading &&
    (!!draft.trim() || files.attachments.length > 0);
  const send = (text: string) => {
    const sent = files.attachments;
    const t = text.trim() || (sent.length ? 'Here are the attached files.' : '');
    if (!t || thinking || history.isPending || busyIn || files.uploading) return;
    // The first shots appear while it answers; stay in this chat instead of jumping to theirs.
    if (film) onChat('film');
    setDraft('');
    files.clear();
    void run(
      { text: t, shot_id: shot?.id, attachments: sent },
      t,
      sent.map((a) => ({ ...a, url: `/api/files/${a.sha256}` })),
    );
  };
  const setModel = useMutation({
    mutationFn: (model: string) => api.setLlmSettings({ model }),
    onSuccess: (v) => {
      qc.setQueryData(['llm'], v);
      setModelOpen(false);
    },
  });
  const [askFresh, setAskFresh] = useState(false);
  const fresh = useMutation({
    mutationFn: () => api.freshChat(pid, own),
    onSuccess: () => {
      setAskFresh(false);
      setShowEarlier(false);
      promptOpened.delete(draftKey);
      setPromptOpen(false);
      refresh();
    },
  });
  // Something the Director still remembers.
  const remembers = current.length > 0;
  const modelName = llm.data && modelLabel(llm.data.provider, llm.data.model);
  // A shot with no Picture refs has nothing to lock its look, and the Director's last
  // request may still be unbuilt: in both cases, building comes before writing the prompt.
  const unbuilt = neededAssets(history.data?.turns.at(-1)?.steps ?? []).some(
    (n) => !assetNamed(have, n.name),
  );
  const noRefs = !!shot && (unbuilt || !shot.refs.some((r) => r.role === 'picture'));
  const written = !!shot && !!joinPromptSections(shot.prompt_sections);
  const experimental = useExperimental();
  const boards = useStoryboards(film ? undefined : shot).query.data;
  const board = boards?.versions[0];
  /** Until the prompt is written from it, the storyboard shows at the end of the chat. */
  const boardCard =
    experimental &&
    !!board &&
    !(written && boardDone(boards)) &&
    // Starting fresh leaves one from before it behind; its button still opens it.
    !(history.data?.fresh_at && board.created_at < history.data.fresh_at);
  /** Storyboards are made in their own chat, for a shot that has its pictures. */
  const canBoard = experimental && !film && !!shot && !noRefs && shot.join?.kind !== 'continues';
  const chips = !shot
    ? ['Direct the first scene', 'Break the story into shots']
    : film
      ? [
          ...(shot.part ? [`Direct the scene “${shot.part}”`] : []),
          'Direct the next scene of the story',
          'Check the storyboard for gaps',
        ]
      : noRefs
        ? [`Find what ${shot.code} needs`]
        : !experimental || shot.join?.kind === 'continues'
          ? [`Write the prompt for ${shot.code}`, `Check ${shot.code} for continuity`]
          : [
              ...(!board || !boardDone(boards)
                ? [PROMPT_DIRECTLY]
                : boardCard
                  ? []
                  : [PROMPT_FROM_BOARD]),
              `Check ${shot.code} for continuity`,
            ];
  const chipText = (c: string) =>
    shot && board && c === PROMPT_FROM_BOARD
      ? promptFrom(shot, board)
      : shot && c === PROMPT_DIRECTLY
        ? `Write the prompt for ${shot.code}`
        : shot && c === `Find what ${shot.code} needs`
          ? `Find what ${shot.code} needs: pick refs from the project for it, and ask me to build any character, place or prop it shows that isn't in the project yet.`
          : c;

  return (
    <section
      aria-label="Director chat"
      style={{ '--chat-w': `${chatWidth}px` } as React.CSSProperties}
      className="relative flex max-w-full min-w-0 flex-[1_1_380px] flex-col border-r border-line bg-[#1b1d2c] xl:min-h-0 xl:flex-[0_0_var(--chat-w)]"
    >
      <ChatResizer />
      <div className="relative flex items-center justify-between gap-3 border-b border-line px-5 py-3">
        <h2 className="m-0 text-[15px] font-medium">Director</h2>
        <button
          type="button"
          aria-expanded={modelOpen}
          onClick={() => setModelOpen((o) => !o)}
          className="inline-flex min-h-11 items-center gap-2 px-1 text-[13px] text-muted"
        >
          {modelName ?? 'Cloud model'}
          <svg aria-hidden="true" width="10" height="6" viewBox="0 0 10 6">
            <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
        {modelOpen && (
          <div className="absolute top-14 right-4 z-10 flex w-[300px] flex-col gap-0.5 rounded-lg bg-[#2b2d3d] p-2 shadow-[0_0_0_1px_#595d6c,0_16px_40px_rgba(0,0,0,0.55)]">
            {modelsFor(llm.data?.provider ?? 'anthropic').map((m) => (
              <button
                key={m.id}
                type="button"
                aria-pressed={llm.data?.model === m.id}
                onClick={() => setModel.mutate(m.id)}
                className={`flex flex-col items-start rounded-md px-3 py-2.5 text-left text-sm font-medium ${llm.data?.model === m.id ? 'bg-accent/15' : 'hover:bg-white/5'}`}
              >
                {m.label}
              </button>
            ))}
            <Link to="/settings" hash="llm" className="px-3 py-2 text-[13px]">
              More in Settings
            </Link>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-2">
        <div role="group" aria-label="Which chat" className="flex flex-wrap gap-2">
          {shot && (
            <Chip on={!film} onClick={() => onChat('shot')}>
              This shot, {shot.code}
            </Chip>
          )}
          <Chip on={film} onClick={() => onChat('film')}>
            Whole film
          </Chip>
        </div>
        {remembers && !thinking && (
          <button
            type="button"
            aria-expanded={askFresh}
            onClick={() => setAskFresh((x) => !x)}
            className="ml-auto min-h-9 px-1 text-[13px] text-muted hover:text-ink"
          >
            Start fresh
          </button>
        )}
      </div>
      {askFresh && (
        <div
          role="group"
          aria-label="Start fresh"
          className="flex flex-wrap items-center gap-2 border-b border-line bg-[#272431] px-5 py-3"
        >
          <p className="m-0 w-full text-[13px]">
            The Director forgets this chat so far. The messages fold away but can be opened again,
            and {film ? 'your shots keep' : `${shot!.code} keeps`} everything saved on{' '}
            {film ? 'them' : 'it'}.
          </p>
          <div className="flex gap-2">
            <button type="button" className={btnQuiet} onClick={() => setAskFresh(false)}>
              Cancel
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={fresh.isPending}
              onClick={() => fresh.mutate()}
            >
              Start fresh now
            </button>
          </div>
          <ErrorText error={fresh.error} />
        </div>
      )}

      <div
        ref={scroller}
        className="flex min-h-[360px] flex-[1_1_0] flex-col gap-5 overflow-y-auto p-5 xl:min-h-0"
        aria-live="polite"
      >
        {history.data?.turns.length === 0 && !live && (
          <p className="m-0 text-muted">
            {film
              ? 'Tell the Director what you want. It reads the story and the storyboard, adds shots, writes prompts and suggests changes you can accept or keep.'
              : `This chat is only about ${shot!.code}. The Director sees this shot, its references and the shots on either side, not the rest of your talk. For planning, and anything said earlier, open Whole film.`}
          </p>
        )}
        {earlier.length > 0 && (
          <button
            type="button"
            aria-expanded={earlierOpen}
            onClick={() => setShowEarlier(!earlierOpen)}
            className={`${btnLink} shrink-0 self-center`}
          >
            {earlierOpen ? 'Hide earlier messages' : 'Show earlier messages'}
          </button>
        )}
        {earlier.length > 0 && !earlierOpen && (
          <p className="m-0 text-center text-[13px] text-muted">
            Started fresh. The Director doesn’t see the earlier messages.
          </p>
        )}
        {visible.map((t) => (
          <Fragment key={t.turn_id}>
            <Turn
              turn={t}
              pid={pid}
              shots={detail.shots}
              awaiting={awaiting}
              have={have}
              debug={!!llm.data?.debug}
              onOpen={film ? openShot : undefined}
              onSend={thinking || busyIn ? undefined : send}
            />
            {t === checked && (
              <SceneReady
                detail={detail}
                ids={t.steps.findLast((s) => s.checked)!.checked!}
                onOpen={film ? openShot : undefined}
                onSend={thinking || busyIn ? undefined : send}
                onShown={toEnd}
              />
            )}
            {t.turn_id === history.data?.fresh_after && (
              <p
                role="separator"
                className="m-0 border-t border-line pt-2 text-center text-[13px] text-muted"
              >
                Started fresh. The Director doesn’t see anything above this line.
              </p>
            )}
          </Fragment>
        ))}
        {live && (
          <Turn
            pid={pid}
            shots={detail.shots}
            awaiting={awaiting}
            have={have}
            live
            turn={{
              turn_id: 'live',
              user: live.user || saved?.user || '',
              attachments: live.files.length ? live.files : (saved?.attachments ?? []),
              shot_id: own ?? null,
              reply: live.reply,
              steps: live.steps,
              proposals: liveProposals,
              note: null,
              created_at: '',
              compacted: false,
            }}
          />
        )}
        {!film && shot && boards && !live && boardCard && (
          <StoryboardCard shot={shot} all={boards} onSend={busyIn ? undefined : send} />
        )}
        {!film && shot && !history.isPending && joinPromptSections(shot.prompt_sections) && (
          // Out of the way of an answer, but still holding any words being edited.
          <div className={live ? 'hidden' : ''}>
            <SavedPrompt
              shot={shot}
              awaiting={awaiting.has(shot.id)}
              folded={promptFolded}
              onOpen={openPrompt}
            />
          </div>
        )}
        {!film && shot && !history.isPending && !thinking && !busyIn && (
          <ShotFixes detail={detail} shot={shot} onSend={send} onShown={toEnd} />
        )}
        <ErrorText error={error ?? history.error} />
      </div>

      <div className="flex flex-col gap-2.5 border-t border-line px-5 pt-3.5 pb-5">
        {busyIn && (
          <p role="status" className="m-0 text-[13px] text-warn">
            The Director is answering in {busyIn}. You can send here when it’s done.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {!thinking && canBoard && !boardCard && (
            <BoardLink
              shotId={shot.id}
              className="inline-flex min-h-9 items-center rounded-lg border border-line px-3 text-[13px] text-[#cfd3e5] no-underline"
            >
              {board ? OPEN_BOARD : written ? NEW_BOARD : BOARD_FIRST}
            </BoardLink>
          )}
          {!thinking &&
            !busyIn &&
            chips.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => send(chipText(c))}
                className="min-h-9 rounded-lg border border-line px-3 text-[13px] text-[#cfd3e5]"
              >
                {c}
              </button>
            ))}
          {!thinking && !film && noRefs && (
            <Link
              to="/library/build"
              search={{ from: 'direct' }}
              className="inline-flex min-h-9 items-center rounded-lg border border-line px-3 text-[13px] text-[#cfd3e5] no-underline"
            >
              Build a character or prop
            </Link>
          )}
        </div>
        <div
          {...dropProps(files)}
          className="flex flex-col gap-1 rounded-[14px] border border-[#75798c] bg-ground px-3.5 pt-3 pb-2"
        >
          <label htmlFor="say" className="text-[13px] text-muted">
            {!film && shot ? `About ${shot.code}, ${shot.title}` : `About ${detail.project.name}`}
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
            placeholder="Tell the Director what to change"
            className="w-full resize-none border-0 bg-transparent p-0 text-[15px] leading-normal text-ink outline-offset-4"
          />
          <PendingAttachments state={files} />
          <div className="flex items-center justify-between gap-2">
            <AttachButton state={files} disabled={thinking} />
            <span className="mr-auto text-[12px] text-faint">
              {history.data && history.data.tokens.input > 0
                ? `${tokens(history.data.tokens.input)} tokens in, ${tokens(history.data.tokens.output)} out so far`
                : ''}
            </span>
            {thinking && (
              <button type="button" className={btnQuiet} onClick={() => api.cancelChat(pid)}>
                Stop
              </button>
            )}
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
  );
}

function Turn({
  turn,
  pid,
  shots,
  awaiting,
  live,
  have,
  debug,
  onOpen,
  onSend,
}: {
  turn: ChatTurn;
  pid: string;
  shots: Shot[];
  awaiting: Set<string>;
  live?: boolean;
  have: ProjectAsset[];
  debug?: boolean;
  onOpen?: (shotId: string) => void;
  onSend?: (text: string) => void;
}) {
  const needs = neededAssets(turn.steps);
  return (
    <div
      data-turn={turn.turn_id}
      className={`flex flex-col gap-2.5 ${turn.compacted ? 'opacity-60' : ''}`}
    >
      {turn.user && (
        <p className="m-0 max-w-[88%] self-end rounded-[14px_14px_4px_14px] bg-[#423a6a] px-3.5 py-2.5 [overflow-wrap:anywhere]">
          {turn.user}
        </p>
      )}
      <SentAttachments files={turn.attachments} />
      {turn.steps.length > 0 && (
        <p className="m-0 text-[13px] text-muted">
          {turn.steps.map((s, i) => (
            <span key={i} className={s.ok ? '' : 'text-faint'}>
              {i ? ' · ' : ''}
              {s.label}
            </span>
          ))}
        </p>
      )}
      {turn.reply && <Markdown text={turn.reply} />}
      {debug && !live && <DebugPrompts turnId={turn.turn_id} />}
      {needs.length > 0 && <NeedsCard pid={pid} needs={needs} have={have} onSend={onSend} />}
      {turn.proposals.map((p) => (
        <ProposalCard
          key={p.id}
          p={p}
          pid={pid}
          shot={shots.find((s) => s.id === p.shot_id)}
          awaiting={awaiting.has(p.shot_id)}
          live={live}
          onOpen={onOpen}
          onSend={onSend}
        />
      ))}
      {turn.note && <p className="m-0 text-sm text-warn">{turn.note}</p>}
      {live && <Thinking />}
    </div>
  );
}

const KIND_LABEL: Record<AssetNeed['kind'], string> = {
  character: 'Character',
  prop: 'Prop',
  scene: 'Place',
};

/**
 * What the Director asked to have built before it goes on. Each one opens the builder, or takes a
 * picture the library already has, whatever it is called there.
 */
function NeedsCard({
  pid,
  needs,
  have,
  onSend,
}: {
  pid: string;
  needs: AssetNeed[];
  have: ProjectAsset[];
  onSend?: (text: string) => void;
}) {
  const [picking, setPicking] = useState<AssetNeed | null>(null);
  const built = (n: AssetNeed) => assetNamed(have, n.name);
  /** The other name of an asset that stands in for this one. */
  const standIn = (n: AssetNeed) => {
    const a = built(n);
    const same = (x: string) => x.trim().toLowerCase() === n.name.trim().toLowerCase();
    return a && [a.name, ...a.also].findLast((x) => !same(x));
  };
  const left = needs.filter((n) => !built(n)).length;
  const shots = [...new Set(needs.flatMap((n) => n.shots))];
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-warn/45 bg-[#272431] p-3.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">
          {left ? 'Build these first' : 'Everything is built'}
        </span>
        <span className={`text-[13px] ${left ? 'text-warn' : 'text-accent'}`}>
          {left ? `${left} of ${needs.length} to build` : 'Ready for refs'}
        </span>
      </div>
      <p className="m-0 text-[13px] text-muted">
        {left
          ? 'These aren’t in the project yet. H3 needs them as Picture refs to keep them the same in every shot. Build opens the builder with the Director’s description ready to send. If the library already has it under any name, use that.'
          : 'They’re in the project now, so the Director can use them as refs.'}
      </p>
      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {needs.map((n) => (
          <li key={`${n.kind}:${n.name}`} className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm">
                {n.name}{' '}
                <span className="text-[13px] text-faint">
                  {KIND_LABEL[n.kind]}
                  {n.shots.length ? `, ${n.shots.join(', ')}` : ''}
                </span>
              </span>
              {built(n) ? (
                <span className="shrink-0 text-[13px] text-accent">
                  {standIn(n) ? `✓ Using ${standIn(n)}` : '✓ Built'}
                </span>
              ) : null}
            </div>
            {!built(n) && (
              <>
                {n.description && <p className="m-0 text-[13px] text-muted">{n.description}</p>}
                <div className="flex flex-wrap gap-2 pb-1">
                  <Link
                    to="/library/build"
                    search={{ kind: n.kind, name: n.name, about: n.description, from: 'direct' }}
                    className={`${btnQuiet} min-h-9`}
                  >
                    Build {n.name}
                  </Link>
                  <button
                    type="button"
                    aria-label={`Use one from the library for ${n.name}`}
                    onClick={() => setPicking(n)}
                    className={`${btnLink} min-h-9`}
                  >
                    Use one from the library
                  </button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
      {!left && onSend && (
        <div>
          <button
            type="button"
            className={btnQuiet}
            onClick={() =>
              onSend(
                `${needs.map((n) => n.name).join(', ')} ${needs.length === 1 ? 'is' : 'are'} built. Pick the refs${shots.length ? ` for ${shots.join(', ')}` : ''} and write the prompt${shots.length > 1 ? 's' : ''}.`,
              )
            }
          >
            Pick refs and write the prompt
          </button>
        </div>
      )}
      {picking && (
        <UseFromLibrary
          projectId={pid}
          kind={picking.kind}
          name={picking.name}
          about={picking.description}
          onClose={() => setPicking(null)}
        />
      )}
    </div>
  );
}

/** Which of an asset's pictures a shot uses, for an asset that has more than the usual one. */
function PicturePicker({
  asset,
  picked = '',
  disabled,
  onPick,
}: {
  asset?: ProjectAsset;
  picked?: string;
  disabled: boolean;
  onPick: (name: string) => void;
}) {
  if (!asset?.views.length) return null;
  return (
    <select
      aria-label={`Which picture of ${asset.name}`}
      className="min-h-9 w-full rounded-lg border border-[#75798c] bg-[#232532] px-2 text-[13px] text-ink disabled:opacity-70"
      value={picked}
      disabled={disabled}
      onChange={(e) => onPick(e.target.value)}
    >
      <option value="">Usual picture</option>
      {asset.views.map((v) => (
        <option key={v.name} value={v.name}>
          {v.name}
        </option>
      ))}
    </select>
  );
}

/** One take, or a clip with cuts inside. Action also picks the action workflow. */
function StylePicker({ shot }: { shot: Shot }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (style: ShotStyle) =>
      api.patchShot(shot.id, { expected_revision: shot.revision, style }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', shot.project_id] }),
  });
  return (
    <span className="flex flex-wrap items-center gap-2">
      <select
        aria-label={`How ${shot.code} is made`}
        className="min-h-9 rounded-lg border border-[#75798c] bg-[#232532] px-2 text-sm text-ink disabled:opacity-70"
        value={save.isPending ? save.variables : shot.style}
        disabled={save.isPending}
        onChange={(e) => save.mutate(e.target.value as ShotStyle)}
      >
        {ShotStyle.options.map((s) => (
          <option key={s} value={s}>
            {STYLE_LABEL[s]}
          </option>
        ))}
      </select>
      <ErrorText error={save.error} />
    </span>
  );
}

const FIELD_LABEL: Record<string, string> = {
  title: 'Title',
  description: 'What happens',
  duration_s: 'Length',
  style: 'Made as',
  part: 'Part',
};

function show(p: Proposal, side: 'before' | 'after'): string {
  const v = p[side];
  if (p.kind === 'set_prompt') {
    const t = joinPromptSections(v.prompt_sections as Record<string, string> | null);
    return side === 'before' && t.length > 600 ? `${t.slice(0, 600)}…` : t;
  }
  if (p.kind === 'set_refs') {
    const r = v as { pictures: string[]; voices: string[] };
    return [
      r.pictures.join(', ') || 'No pictures',
      r.voices.length ? `Voices: ${r.voices.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('. ');
  }
  return Object.entries(v)
    .map(
      ([k, x]) =>
        `${Object.keys(v).length > 1 ? `${FIELD_LABEL[k] ?? k}: ` : ''}${k === 'duration_s' ? `${String(x)} s` : k === 'style' ? STYLE_LABEL[x as ShotStyle] : String(x)}`,
    )
    .join('\n');
}

function ProposalCard({
  p,
  pid,
  shot,
  awaiting,
  live,
  onOpen,
  onSend,
}: {
  p: Proposal;
  pid: string;
  /** The shot as it is now; missing once it is deleted. */
  shot?: Shot;
  /** The shot has a suggested prompt that isn't decided yet. */
  awaiting: boolean;
  /** Still being streamed: the card is replaced when the turn ends, so nothing is typed into it. */
  live?: boolean;
  /** In the Whole film chat, opens the shot's own chat, where its prompt is. */
  onOpen?: (shotId: string) => void;
  onSend?: (text: string) => void;
}) {
  const qc = useQueryClient();
  const experimental = useExperimental();
  const written = !!joinPromptSections(shot?.prompt_sections ?? null);
  const suggested = (p.after.prompt_sections ?? {}) as Record<string, string>;
  /** The filmmaker's version of a suggested prompt, while they edit it. */
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  /** Resolves once the chat shows the change, so the buttons can't be pressed again before. */
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['project', pid] });
    void qc.invalidateQueries({ queryKey: ['shot', p.shot_id] });
    return qc.invalidateQueries({ queryKey: ['chat', pid] });
  };
  const decide = useMutation({
    mutationFn: (accept: boolean) =>
      api.decideProposal(pid, p.id, accept, accept && edit ? { prompt_sections: edit } : {}),
    onSuccess: () => setEdit(null),
    onSettled: refresh,
  });
  const restore = useMutation({
    mutationFn: () => api.restorePrompt(pid, p.id),
    onSettled: refresh,
  });
  /** This prompt is the shot's own now, and it replaced another one. */
  const canRestore =
    p.kind === 'set_prompt' &&
    p.status === 'accepted' &&
    !live &&
    !!show(p, 'before') &&
    samePrompt(shot?.prompt_sections, suggested);
  const mark = {
    pending: ['Suggested', 'text-accent'],
    accepted: [
      p.after.auto ? 'Saved' : p.after.edited ? 'Accepted with your edits' : 'Accepted',
      'text-accent-soft',
    ],
    declined: ['Not used', 'text-faint'],
    stale: ['Out of date', 'text-warn'],
  }[p.status];
  const what = { revise_shot: '', set_refs: ', refs', set_prompt: ', prompt' }[p.kind];
  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-line bg-[#232532] p-3.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">
          {p.shot_code}
          {what}
        </span>
        <span className={`text-[13px] ${mark[1]}`}>{mark[0]}</span>
      </div>
      {p.reason && <p className="m-0 text-[13px] text-muted">{p.reason}</p>}
      {p.status !== 'accepted' && !(p.kind === 'set_prompt' && !show(p, 'before')) && (
        <p className="m-0 text-sm whitespace-pre-wrap text-faint line-through decoration-[#75798c]">
          {show(p, 'before') || '(empty)'}
        </p>
      )}
      {p.kind !== 'set_prompt' ? (
        <p className="m-0 text-sm whitespace-pre-wrap">{show(p, 'after')}</p>
      ) : p.status === 'pending' ? (
        // In full: it is what gets approved.
        <div className="flex max-h-[420px] flex-col gap-4 overflow-y-auto">
          <PromptSections
            sections={edit ?? suggested}
            onEdit={edit ? setEdit : undefined}
            lockStudio
          />
        </div>
      ) : (
        <details className="text-sm">
          <summary className="cursor-pointer text-[13px] text-muted">Show this prompt</summary>
          <p className="m-0 mt-2 max-h-[420px] overflow-y-auto whitespace-pre-wrap">
            {show(p, 'after')}
          </p>
        </details>
      )}
      {p.status === 'pending' && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={btnQuiet}
            disabled={decide.isPending || (!!edit && !joinPromptSections(edit))}
            onClick={() => decide.mutate(true)}
          >
            {p.kind !== 'set_prompt'
              ? 'Accept change'
              : edit
                ? 'Accept with my edits'
                : 'Accept prompt'}
          </button>
          {p.kind === 'set_prompt' && !live && (
            <button
              type="button"
              className={btnLink}
              disabled={decide.isPending}
              onClick={() => setEdit(edit ? null : { ...suggested })}
            >
              {edit ? 'Discard edits' : 'Edit'}
            </button>
          )}
          <button
            type="button"
            className={btnLink}
            disabled={decide.isPending}
            onClick={() => decide.mutate(false)}
          >
            {p.kind === 'set_prompt' && !show(p, 'before') ? 'Don’t use it' : 'Keep mine'}
          </button>
        </div>
      )}
      {p.status === 'accepted' && shot && !written && (
        <div className="flex flex-col items-start gap-2">
          <p className="m-0 text-[13px] text-muted">
            {awaiting
              ? `Accept the suggested prompt for ${shot.code} to render it.`
              : `${shot.code} has no H3 prompt yet, so it can’t render.`}
          </p>
          {!awaiting && (
            <div className="flex flex-wrap gap-2">
              {experimental && !onOpen && shot.join?.kind !== 'continues' && (
                <BoardLink shotId={shot.id} className={btnQuiet}>
                  {BOARD_FIRST}
                </BoardLink>
              )}
              <button
                type="button"
                className={btnQuiet}
                disabled={!onSend}
                onClick={() => onSend?.(`Write the prompt for ${shot.code}`)}
              >
                Write the prompt
              </button>
            </div>
          )}
        </div>
      )}
      {p.status === 'accepted' && written && onOpen && (
        <div>
          <button type="button" className={btnQuiet} onClick={() => onOpen(p.shot_id)}>
            Read the prompt and render {p.shot_code}
          </button>
        </div>
      )}
      {canRestore && (
        <div>
          <button
            type="button"
            className={btnLink}
            disabled={restore.isPending}
            onClick={() => restore.mutate()}
          >
            Go back to the old prompt
          </button>
        </div>
      )}
      <ErrorText error={decide.error ?? restore.error} />
    </div>
  );
}

/** The prompt the next render of this shot sends, to read or change right before rendering. */
function SavedPrompt({
  shot,
  awaiting,
  folded,
  onOpen,
}: {
  shot: Shot;
  awaiting: boolean;
  /** One line instead of the words, after the chat started fresh. Words being edited stay open. */
  folded: boolean;
  onOpen: () => void;
}) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  /** The prompt the edits started from. */
  const [from, setFrom] = useState<Record<string, string> | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['project', shot.project_id] });
    void qc.invalidateQueries({ queryKey: ['shot', shot.id] });
    void qc.invalidateQueries({ queryKey: ['takes', shot.id] });
  };
  const save = useMutation({
    mutationFn: (sections: Record<string, string>) =>
      api.patchShot(shot.id, { expected_revision: shot.revision, prompt_sections: sections }),
    onSuccess: () => {
      setEdit(null);
      render.reset();
      refresh();
    },
  });
  const render = useMutation({ mutationFn: () => api.submitShot(shot.id), onSettled: refresh });
  const busy = shot.status === 'queued' || shot.status === 'running';
  if (folded && !edit)
    return (
      <div className="flex flex-wrap items-center justify-between gap-x-3 rounded-lg border border-line px-3.5 py-1">
        <span className="text-[13px] text-muted">{shot.code} still has its saved prompt</span>
        <button
          type="button"
          aria-label="Show saved prompt"
          className={`${btnLink} -mr-3`}
          onClick={onOpen}
        >
          Show
        </button>
      </div>
    );
  return (
    <section
      aria-label={`Prompt for ${shot.code}`}
      className="flex flex-col gap-2.5 rounded-lg border border-accent/45 bg-[#232532] p-3.5"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="m-0 text-sm font-medium">{shot.code}, prompt for the next render</h3>
        <span className="text-[13px] text-muted">{edit ? 'Editing' : 'Saved'}</span>
      </div>
      <div className="flex max-h-[320px] flex-col gap-4 overflow-y-auto">
        <PromptSections
          sections={edit ?? shot.prompt_sections ?? {}}
          onEdit={edit ? setEdit : undefined}
          lockStudio
        />
      </div>
      {edit && !samePrompt(from, shot.prompt_sections) && (
        <p className="m-0 text-[13px] text-warn">
          A newer prompt was saved while you were editing. Saving yours replaces it.
        </p>
      )}
      {awaiting && !edit && (
        <p className="m-0 text-[13px] text-warn">
          This is the old prompt. To render the Director’s newer one above, press Accept prompt on
          it first.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {edit ? (
          <>
            <button
              type="button"
              className={btnPrimary}
              disabled={save.isPending || !joinPromptSections(edit)}
              onClick={() => save.mutate(edit)}
            >
              Save prompt
            </button>
            <button type="button" className={btnLink} onClick={() => setEdit(null)}>
              Discard edits
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={btnPrimary}
              disabled={busy || render.isPending}
              onClick={() => render.mutate()}
            >
              {shot.status === 'queued'
                ? 'Waiting for a pod'
                : busy
                  ? 'Rendering'
                  : `Render ${shot.code}`}
            </button>
            <button
              type="button"
              className={btnLink}
              onClick={() => {
                setFrom(shot.prompt_sections);
                setEdit({ ...shot.prompt_sections });
              }}
            >
              Edit
            </button>
          </>
        )}
      </div>
      <ErrorText error={save.error ?? render.error} />
    </section>
  );
}

// ---------- Shot pane ----------

/** Warns about a place picture that doesn't show what the shot's camera sees. */
export function PlaceWarning({ shot }: { shot: Shot }) {
  return wrongPlaces(shot).map((p) => (
    <p key={p.asset_id} className="m-0 text-sm text-warn">
      The {p.name} picture doesn’t show what this camera sees. {p.why}
    </p>
  ));
}

/** Where the Director put the action and the camera. */
function Staging({ shot }: { shot: Shot }) {
  const st = shot.staging;
  if (!st) return null;
  return (
    <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      {(
        [
          ['Action', st.action_in],
          ['Camera', st.camera_in],
          ['In view', st.camera_sees],
        ] as const
      ).map(([k, v]) => (
        <Fragment key={k}>
          <dt className="text-muted">{k}</dt>
          <dd className="m-0">{v}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** What the checks before a render can say about joins, beyond a take that isn't there. */
/** S1-C1 and S1-C2, or S1-C1, S1-C2 and S1-C4. */
const runName = (codes: string[]) => `${codes.slice(0, -1).join(', ')} and ${codes.at(-1)}`;

const JOIN_ISSUES = ['JOIN_PROMPT', 'JOIN_PLACE', 'JOIN_SIZE', 'JOIN_WORKFLOW', 'JOIN_TOO_LONG'];

function ShotPane({
  detail,
  shot,
  onPick,
}: {
  detail: ProjectDetail;
  shot: Shot;
  onPick: (id: string) => void;
}) {
  const qc = useQueryClient();
  const pid = detail.project.id;
  const i = detail.shots.findIndex((s) => s.id === shot.id);
  const [desc, setDesc] = useState(shot.description);
  const [picking, setPicking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [adding, setAdding] = useState<'before' | 'after' | null>(null);
  const [playing, setPlaying] = useState<Playing | null>(null);
  const [loop, setLoop] = useState(false);
  const joinVideo = useRef<HTMLVideoElement>(null);
  const takes = useQuery({ queryKey: ['takes', shot.id], queryFn: () => api.takes(shot.id) });
  const view = useQuery({
    queryKey: ['render', shot.id],
    queryFn: () => api.shotRender(shot.id),
  }).data;
  const preflight = useQuery({
    queryKey: ['preflight', shot.id, shot.revision],
    queryFn: () => api.preflight(shot.id),
  }).data;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['render'] });
    void qc.invalidateQueries({ queryKey: ['preflight', shot.id] });
    void qc.invalidateQueries({ queryKey: ['project', pid] });
    void qc.invalidateQueries({ queryKey: ['takes', shot.id] });
  };
  const save = useMutation({
    mutationFn: (description: string) =>
      api.patchShot(shot.id, { expected_revision: shot.revision, description }),
    onSettled: refresh,
  });
  const refs = useMutation({
    mutationFn: (next: ShotMaterialsBody['refs']) =>
      api.setMaterials(shot.id, { expected_revision: shot.revision, refs: next }),
    onSettled: refresh,
  });
  const submit = useMutation({ mutationFn: () => api.submitShot(shot.id), onSettled: refresh });

  const sendRun = useMutation({ mutationFn: () => api.submitRun(shot.id), onSettled: refresh });

  const stop = useMutation({
    mutationFn: (jobId: string) => api.cancelJob(jobId),
    onSettled: refresh,
  });

  const cut = useMutation({
    mutationFn: (jobId: string) => api.setCut(shot.id, jobId),
    onSettled: () => {
      refresh();
      // The shots beside this one can be made from the take now.
      void qc.invalidateQueries({ queryKey: ['preflight'] });
      void qc.invalidateQueries({ queryKey: ['film', pid] });
    },
  });

  const experimental = useExperimental();
  const pictures = shot.refs.filter((r) => r.role === 'picture');
  const voices = shot.refs.filter((r) => r.role === 'voice');
  /** Characters on the shot whose own voice isn't. */
  const missingVoices = detail.assets.filter(
    (a) =>
      a.voice_id &&
      pictures.some((r) => r.asset_id === a.asset_id) &&
      !voices.some((r) => r.asset_id === a.voice_id),
  );
  const take = takes.data?.[0];
  const clip = take?.outputs.find((o) => o.mime.startsWith('video/')) ?? take?.outputs[0];
  const busy = shot.status === 'queued' || shot.status === 'running';
  const prompt = joinPromptSections(shot.prompt_sections);
  const job = view?.job;
  const step = busy && job?.steps.find((s) => s.state === 'now' || s.state === 'problem');
  /** The ends this shot is rendered to fit. */
  const joins = [view?.before, view?.after]
    .filter((s) => !!s)
    .filter((s) => s.state !== 'cut' && !s.theirs);
  const blocked = joins.find((s) => !s.take && !s.coming);
  const toJoin = joins.find((s) => s.state !== 'joined' && !s.fits);
  const joinIssues = [...(preflight?.problems ?? []), ...(preflight?.warnings ?? [])].filter((p) =>
    JOIN_ISSUES.includes(p.code),
  );
  const blockoutIssues = [...(preflight?.problems ?? []), ...(preflight?.warnings ?? [])].filter(
    (p) =>
      p.code.startsWith('BLOCKOUT_') ||
      [
        'CARD_PROMPT',
        'CARD_JOIN',
        'CAST_MISSING',
        'SOUND_WITHOUT_VOICE',
        'VOICE_NOT_USED',
      ].includes(p.code),
  );
  const checks: [boolean, string][] = [
    [shot.duration_s >= 4 && shot.duration_s <= 15, `${shot.duration_s} s, within H3’s 4 to 15`],
    [
      pictures.length > 0,
      pictures.length ? `${pictures.length} of ${MAX_PICTURES} pictures` : 'No picture refs yet',
    ],
    [
      !voices.length || pictures.length > 0,
      voices.length ? `${voices.length} of ${MAX_VOICES} voices` : 'No voices',
    ],
    [
      !!prompt,
      prompt
        ? `Prompt written, ${prompt.length.toLocaleString()} characters`
        : 'No approved prompt yet',
    ],
    [prompt.length <= 7000, 'Under H3’s 7,000 characters'],
    ...joins.map((s): [boolean, string] =>
      s.take
        ? [
            true,
            s.take.has_data
              ? `${s.code}’s take ${s.take.number} has its data saved`
              : `${s.code}’s take ${s.take.number} is read from its video, as it saved no data`,
          ]
        : s.coming
          ? [true, `${s.code} is being rendered, and this shot waits for its take`]
          : [false, `No approved take for ${s.code}`],
    ),
    ...blockoutIssues.map((p): [boolean, string] => [false, p.message]),
    ...joinIssues.map((p): [boolean, string] => [false, p.message]),
  ];

  const toggle = (asset_id: string, role: 'picture' | 'voice') => {
    const on = shot.refs.some((r) => r.asset_id === asset_id);
    const next = on
      ? shot.refs.filter((r) => r.asset_id !== asset_id)
      : [...shot.refs, { asset_id, role }];
    refs.mutate(next.map((r) => ({ asset_id: r.asset_id, role: r.role })));
  };

  /** Uses another of an asset's pictures in this shot; empty for the usual one. */
  const pickPicture = (asset_id: string, picture: string) =>
    refs.mutate(
      shot.refs.map((r) => ({
        asset_id: r.asset_id,
        role: r.role,
        ...(r.asset_id === asset_id && { picture }),
      })),
    );

  return (
    <div className="flex flex-1 flex-wrap gap-6 px-6 pt-5 pb-4">
      <div className="flex min-w-0 flex-[999_1_440px] flex-col gap-3.5">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <div className="flex items-baseline gap-3">
            <h1 className="m-0 text-2xl font-medium tracking-tight">{shot.title}</h1>
            <span className="text-sm text-muted">
              {shot.code}, {shot.duration_s} s
            </span>
            <StylePicker shot={shot} />
          </div>
          <div className="flex flex-wrap">
            <button
              type="button"
              aria-label="Previous shot"
              disabled={i <= 0}
              onClick={() => onPick(detail.shots[i - 1]!.id)}
              className={`${btnLink} w-11 px-0`}
            >
              ‹
            </button>
            <button
              type="button"
              aria-label="Next shot"
              disabled={i >= detail.shots.length - 1}
              onClick={() => onPick(detail.shots[i + 1]!.id)}
              className={`${btnLink} w-11 px-0`}
            >
              ›
            </button>
            {(['before', 'after'] as const).map((side) => (
              <button key={side} type="button" className={btnLink} onClick={() => setAdding(side)}>
                Add shot {side}
              </button>
            ))}
            {/* The newest take, which is the one the player shows. */}
            {take && shot.cut_job_id === take.id ? (
              <span className="flex min-h-11 items-center px-3 text-sm text-muted">
                Take {takes.data!.length} is in the cut
              </span>
            ) : (
              <button
                type="button"
                disabled={!take || cut.isPending}
                title={take ? undefined : `${shot.code} has no finished take yet`}
                onClick={() => take && cut.mutate(take.id)}
                className={`${btnLink} disabled:cursor-default disabled:opacity-45`}
              >
                {take ? `Use take ${takes.data!.length} in the cut` : 'Use in the cut'}
              </button>
            )}
            <button
              type="button"
              aria-label={`Delete ${shot.code}`}
              onClick={() => setDeleting(true)}
              className={`${btnLink} text-warn!`}
            >
              Delete shot
            </button>
          </div>
        </div>
        <ErrorText error={cut.error} />
        {adding && (
          <AddShotDialog
            detail={detail}
            shot={shot}
            side={adding}
            onAdded={onPick}
            onClose={() => setAdding(null)}
          />
        )}
        {deleting && (
          <DeleteShotDialog
            detail={detail}
            shot={shot}
            takes={takes.data?.length ?? 0}
            onPick={onPick}
            onClose={() => setDeleting(false)}
          />
        )}
        {/* The words sit beside the player, and drop below it when there is no room. */}
        <div className="flex flex-wrap items-start gap-x-6 gap-y-3.5">
          <div className="relative aspect-video min-w-0 flex-[999_1_480px] max-w-[min(760px,calc(44dvh*16/9))] overflow-hidden rounded-lg bg-[#262837]">
            {playing ? (
              <video
                key={playing.url}
                ref={joinVideo}
                loop={loop}
                src={playing.url}
                controls
                autoPlay
                onTimeUpdate={(e) => {
                  const time = e.currentTarget.currentTime;
                  setPlaying((p) => p && { ...p, time });
                }}
                onEnded={() => setPlaying(null)}
                onError={() => setPlaying(null)}
                className="absolute inset-0 h-full w-full object-cover"
                aria-label="The join between two takes"
              />
            ) : clip && !busy ? (
              <video
                key={clip.url}
                src={clip.url}
                controls
                className="absolute inset-0 h-full w-full object-cover"
                aria-label={`Latest take of ${shot.code}`}
              />
            ) : (
              <>
                <p className="absolute inset-0 m-0 flex items-center justify-center text-muted">
                  {step ? step.name : busy ? 'Rendering on a pod' : 'Not rendered yet'}
                </p>
                {view?.handoff && (
                  <figure className="absolute bottom-4 left-4 m-0 flex w-[200px] max-w-[45%] flex-col gap-1.5 rounded-lg bg-ground/90 p-2">
                    <Pic
                      src={view.handoff.picture_url}
                      alt=""
                      className="aspect-video w-full rounded object-cover saturate-70"
                    />
                    <figcaption className="text-xs text-[#cfd3e5]">
                      {busy
                        ? `Starting from ${view.handoff.code}’s last frame`
                        : `${shot.code} will start from this frame of ${view.handoff.code}, take ${view.handoff.number}`}
                    </figcaption>
                  </figure>
                )}
              </>
            )}
            {busy && <Sweep />}
          </div>
          <div className="flex min-w-0 flex-[1_1_340px] flex-col gap-3.5">
            <div className="flex flex-col gap-1">
              <label htmlFor="happens" className="text-[13px] text-muted">
                What happens. Edit it here, or ask the Director.
              </label>
              <textarea
                id="happens"
                rows={3}
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                onBlur={() => desc !== shot.description && save.mutate(desc)}
                className="field-sizing-content min-h-24 w-full resize-y rounded-lg border border-transparent bg-[#232532] px-3.5 py-3 text-base leading-normal text-ink"
              />
              <ErrorText error={save.error} />
            </div>
            <Staging shot={shot} />
          </div>
        </div>
        {playing && (
          <JoinSteps
            time={playing.time}
            loop={loop}
            onSeek={(s) => {
              const v = joinVideo.current;
              if (!v) return;
              v.pause();
              v.currentTime = Math.min(s, v.duration ? v.duration - 0.5 / FILM_FPS : s);
              setPlaying((p) => p && { ...p, time: v.currentTime });
            }}
            onLoop={setLoop}
            onClose={() => setPlaying(null)}
          />
        )}
        {view && (
          <>
            <ShotSeams shot={shot} view={view} onPick={onPick} />
            <JoinTimeline
              shots={detail.shots}
              shot={shot}
              view={view}
              playing={playing}
              onPlay={(url) => setPlaying({ url, time: 0 })}
            />
          </>
        )}
        <CardsPanel detail={detail} shot={shot} />
        <StoryboardInUse shot={shot} />
        <BlockoutPanel key={shot.id} shot={shot} offered={experimental} />
      </div>

      <aside
        aria-label="Render and references"
        className="flex min-w-0 flex-[1_1_280px] flex-col gap-3.5"
      >
        {view && (
          <>
            <h2 className="m-0 text-[15px] font-medium">This render</h2>
            <RenderPlan plan={view.plan} />
            {job && <RenderProgress job={job} />}
          </>
        )}
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          <h2 className="m-0 text-[15px] font-medium">Before it renders</h2>
          {checks.map(([ok, text]) => (
            <div
              key={text}
              className={`flex gap-2 text-[13px] ${ok ? 'text-accent' : 'text-warn'}`}
            >
              <span aria-hidden="true">{ok ? '✓' : '!'}</span>
              <span>{text}</span>
            </div>
          ))}
        </div>
        <ErrorText error={submit.error ?? sendRun.error ?? stop.error} />
        <div className="flex flex-col gap-2">
          <button
            type="button"
            className={btnPrimary}
            disabled={busy || !prompt || !!blocked || submit.isPending}
            onClick={() => submit.mutate()}
          >
            {busy
              ? shot.status === 'queued'
                ? 'Waiting for a pod'
                : 'Rendering'
              : blocked
                ? `No approved take for ${blocked.code}`
                : take && toJoin
                  ? `Render again to join ${toJoin.code}`
                  : take
                    ? 'Render another take'
                    : 'Render this shot'}
          </button>
          {view?.run && (
            <>
              <button
                type="button"
                className={blocked && !busy ? btnPrimary : btnQuiet}
                disabled={sendRun.isPending}
                onClick={() => sendRun.mutate()}
              >
                Render {view.run.length} joined shots
              </button>
              <p className="m-0 text-[13px] text-muted">
                Sends {runName(view.run)} at once. Each waits for the one it is made from, then
                starts on its new take. A new take goes in the cut if its shot has none there. Write
                the prompts first: they are written without seeing those takes.
              </p>
            </>
          )}
          {busy && job?.busy && (
            <button
              type="button"
              className={btnQuiet}
              disabled={stop.isPending}
              onClick={() => stop.mutate(job.id)}
            >
              Stop this render
            </button>
          )}
          {shot.status === 'queued' && (
            <Link
              to="/render"
              search={{ view: 'queue', group: 'waiting' }}
              className="text-center text-[13px] text-accent"
            >
              See why it waits in the Queue
            </Link>
          )}
          <Link to="/direct/$shotId/takes" params={{ shotId: shot.id }} className={btnQuiet}>
            {takes.data?.length
              ? `See ${takes.data.length} ${takes.data.length === 1 ? 'take' : 'takes'}`
              : 'Takes and prompt'}
          </Link>
        </div>
        <div className="flex min-h-11 items-center justify-between border-t border-line pt-2">
          <h2 className="m-0 text-[15px] font-medium">References</h2>
          <button
            type="button"
            aria-expanded={picking}
            onClick={() => setPicking((x) => !x)}
            className={`${btnLink} px-0`}
          >
            {picking ? 'Done' : 'Add or remove'}
          </button>
        </div>
        {picking ? (
          <div className="flex max-h-[560px] min-h-[200px] flex-col gap-0.5 overflow-y-auto">
            {detail.assets
              .filter((a) => a.kind !== 'music')
              .map((a) => {
                const role = a.kind === 'voice' ? 'voice' : 'picture';
                const on = shot.refs.some((r) => r.asset_id === a.asset_id);
                const full =
                  !on &&
                  (role === 'voice'
                    ? voices.length >= MAX_VOICES
                    : pictures.length >= MAX_PICTURES);
                return (
                  <label
                    key={a.asset_id}
                    className={`flex min-h-13 cursor-pointer items-center gap-3 rounded-md py-1 pr-2 pl-1 ${on ? 'bg-accent/10' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={full || refs.isPending}
                      onChange={() => toggle(a.asset_id, role)}
                      className="ml-1.5 h-[18px] w-[18px] accent-accent"
                    />
                    {role === 'voice' ? (
                      <VoiceIcon />
                    ) : (
                      <Pic src={a.url} alt="" className="h-9 w-16 rounded object-cover" />
                    )}
                    <span className="text-sm">
                      {a.name}
                      <br />
                      <span className="text-xs text-muted">{a.kind}</span>
                    </span>
                  </label>
                );
              })}
            <p className="m-0 text-[13px] text-muted">
              Up to {MAX_PICTURES} pictures and {MAX_VOICES} voices, in the order they load.
            </p>
            <Link to="/library/build" className={btnQuiet}>
              Build something new
            </Link>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-x-2.5 gap-y-3">
              {pictures.map((r, n) => (
                <figure key={r.asset_id} className="m-0 flex flex-col gap-1">
                  <Pic src={r.url} alt="" className="aspect-video w-full rounded object-cover" />
                  <figcaption className="text-[13px]">
                    {refLabel(r)}
                    <br />
                    <span className="text-faint">Picture {n + 1}</span>
                  </figcaption>
                  <PicturePicker
                    asset={detail.assets.find((a) => a.asset_id === r.asset_id)}
                    picked={r.picture}
                    disabled={refs.isPending}
                    onPick={(p) => pickPicture(r.asset_id, p)}
                  />
                </figure>
              ))}
            </div>
            {voices.map((v, n) => (
              <div key={v.asset_id} className="flex items-center gap-2.5 text-[13px]">
                <span>{v.voice_of ? `The voice of ${v.voice_of}` : v.name}</span>
                <span className="ml-auto text-faint">Voice {n + 1}</span>
              </div>
            ))}
            {missingVoices.map((c) => (
              <button
                key={c.asset_id}
                type="button"
                className={btnQuiet}
                disabled={voices.length >= MAX_VOICES || refs.isPending}
                onClick={() => toggle(c.voice_id!, 'voice')}
              >
                Add the voice of {c.name}
              </button>
            ))}
            <PlaceWarning shot={shot} />
          </>
        )}
        <ErrorText error={refs.error} />
      </aside>
    </div>
  );
}

// ---------- Filmstrip ----------

function Strip({
  detail,
  current,
  onPick,
}: {
  detail: ProjectDetail;
  current?: string;
  onPick: (id: string) => void;
}) {
  const parts = useMemo(() => byPart(detail.shots), [detail.shots]);
  // In a long film the open shot can be far off the side: bring it into view when it changes.
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = row.current;
    const on = el?.querySelector('[aria-pressed="true"]');
    if (!el || !on) return;
    const box = el.getBoundingClientRect();
    const frame = on.getBoundingClientRect();
    if (frame.left < box.left || frame.right > box.right)
      el.scrollLeft += frame.left - box.left - (box.width - frame.width) / 2;
  }, [current]);
  const rendered = detail.shots.filter((s) => s.status === 'succeeded').length;
  const total = detail.shots.reduce((a, s) => a + s.duration_s, 0);
  const qc = useQueryClient();
  const stage = useMutation({
    mutationFn: () => api.stage(detail.project.id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['batch', detail.project.id] }),
  });
  const unwritten = (stage.data?.skipped ?? []).filter((s) =>
    s.problems.some((p) => p.code === 'NO_PROMPT'),
  ).length;
  return (
    <div className="flex shrink-0 flex-col gap-2.5 border-t border-line bg-[#1b1d2c] pt-3 pb-3.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-6">
        <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
          <h2 className="m-0 text-[15px] font-medium">{detail.project.name}</h2>
          <span className="text-[13px] text-muted">
            {detail.shots.length} {detail.shots.length === 1 ? 'shot' : 'shots'}, {runtime(total)},{' '}
            {rendered} rendered. Outlined frames are planned, filled ones are rendered.
            {detail.shots.some((s) => s.join) && ' Linked frames play as one take.'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {stage.data && (
            <span role="status" className="text-[13px] text-[#cfd3e5]">
              Batch {stage.data.batch.number}: {stage.data.batch.counts.staged} staged
              {stage.data.skipped.length ? `, ${stage.data.skipped.length} left out` : ''}
              {unwritten ? ` (${unwritten} without an approved prompt)` : ''}.{' '}
              <Link to="/render">Send it from Render</Link>
            </span>
          )}
          <ErrorText error={stage.error} />
          <button
            type="button"
            className={`${btnQuiet} min-h-9`}
            disabled={stage.isPending || detail.shots.length === 0}
            onClick={() => stage.mutate()}
          >
            Stage every shot
          </button>
        </div>
      </div>
      <div ref={row} className="flex gap-4.5 overflow-x-auto px-6 pt-1 pb-2.5">
        {parts.map((p, n) => (
          <div key={n} className="flex flex-none flex-col gap-1.5">
            <span className="text-[13px] whitespace-nowrap text-muted">{p.name || 'No part'}</span>
            <div className="flex gap-[3px]">
              {p.shots.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={s.id === current}
                  aria-label={`${s.code}, ${s.title}, ${s.duration_s} seconds${s.join ? ', one take with the shot before' : ''}`}
                  onClick={() => onPick(s.id)}
                  style={{ width: `${Math.max(36, s.duration_s * 9)}px` }}
                  className="relative flex flex-none flex-col gap-1.5 text-left"
                >
                  <JoinMark join={s.join} className="absolute top-[23px] -left-3 z-1 w-5" />
                  <span
                    className={`block h-14 w-full rounded ${s.status === 'succeeded' ? 'bg-accent/60' : s.status === 'queued' || s.status === 'running' ? 'bg-accent/25' : 'border border-muted/50'} ${s.id === current ? 'shadow-[0_0_0_2px_#161826,0_0_0_4px_#b5abfc]' : ''}`}
                  />
                  <span className="text-xs text-muted">{s.code}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
