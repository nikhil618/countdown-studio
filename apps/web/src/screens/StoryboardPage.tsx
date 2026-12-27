import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Attachment, Shot, ShotStoryboards, StoryboardChat } from '@studio/shared';
import { api } from '../api';
import { useCurrent } from '../state';
import { SentAttachments } from '../components/Attachments';
import { Thinking } from '../components/Thinking';
import { BuildChat, type QueueRow } from '../components/BuildChat';
import { DebugPrompts } from '../components/DebugPrompts';
import { Markdown } from '../components/Markdown';
import { Pic } from '../components/Pic';
import { PageSpinner } from '../components/Spinner';
import { Modal } from '../components/ProjectDialogs';
import { Panel, boardState, useStoryboards } from '../components/Storyboard';
import { Chip, ErrorText, btnLink, btnPrimary, btnQuiet } from '../components/ui';

/** A shot's storyboard: its chat, its panels, and the merge into one picture. */
export function StoryboardScreen() {
  const { shotId } = useParams({ from: '/library/storyboards/$shotId' });
  const shot = useQuery({ queryKey: ['shot', shotId], queryFn: () => api.shot(shotId) });
  const boards = useStoryboards(shot.data);
  const chat = useQuery({
    queryKey: ['storyboard-chat', shotId, shot.data?.revision],
    queryFn: () => api.storyboardChat(shotId),
    enabled: !!shot.data,
    // Also when this page opens in the middle of an answer.
    refetchInterval: (q) => (q.state.data?.running ? 1500 : false),
  });
  const error = shot.error ?? boards.query.error ?? chat.error;
  if (shot.data && boards.query.data && chat.data)
    return (
      <main className="flex min-h-0 flex-1 flex-wrap xl:h-[calc(100vh-56px)] xl:flex-none xl:flex-nowrap xl:overflow-hidden">
        <Chat key={`chat:${shotId}`} shot={shot.data} chat={chat.data} all={boards.query.data} />
        <Boards
          key={shotId}
          shot={shot.data}
          all={boards.query.data}
          blocked={chat.data.blocked}
          act={boards.act}
        />
      </main>
    );
  if (error)
    return (
      <main className="p-8">
        <ErrorText error={error} />
      </main>
    );
  return <PageSpinner label="Opening the storyboard" />;
}

const DOTS = { done: '#6fcf97', pending: '#f2c94c', failed: '#eb8c7f' };

type Take = ShotStoryboards['versions'][number]['panels'][number]['takes'][number];
const takeState = (t: Take) =>
  t.status === 'making'
    ? 'Being drawn'
    : t.status === 'waiting'
      ? (t.waiting_for ?? 'Waiting for a pod')
      : t.status === 'failed'
        ? (t.error ?? 'It failed')
        : '';

/** Every panel picture sent to the pods, newest first. */
function queueOf(all: ShotStoryboards): QueueRow[] {
  return all.versions.flatMap((b) =>
    b.panels
      .flatMap((p, i) => p.takes.map((t, k) => ({ t, k, n: i + 1 })))
      .sort((x, y) => (x.k === y.k ? y.n - x.n : y.k - x.k))
      .map(({ t, k, n }): QueueRow => {
        const failed = t.status === 'failed';
        const pending = t.status === 'making' || t.status === 'waiting';
        const color = pending ? DOTS.pending : failed ? DOTS.failed : DOTS.done;
        return {
          key: t.job_id,
          name: `Panel ${n}${k ? `, take ${k + 1}` : ''}`,
          sub: takeState(t) || `Storyboard ${b.number}`,
          state:
            t.status === 'making' ? 'Rendering' : pending ? 'Waiting' : failed ? 'Failed' : 'Done',
          dot: color,
          tone: pending || failed ? color : '#cfd3e5',
          pending,
          failed,
        };
      }),
  );
}

function Chat({ shot, chat, all }: { shot: Shot; chat: StoryboardChat; all: ShotStoryboards }) {
  const qc = useQueryClient();
  const debug = useQuery({ queryKey: ['llm'], queryFn: api.llmSettings }).data?.debug;
  const say = useMutation({
    mutationFn: (m: { text: string; attachments: Attachment[] }) =>
      api.storyboardMessage(shot.id, m.text, m.attachments),
    onSettled: () => qc.invalidateQueries({ queryKey: ['storyboard-chat', shot.id] }),
  });
  // The answer shows as it goes: the plan first, then each panel sent off.
  const busy = say.isPending || chat.running;
  useEffect(() => {
    if (!say.isPending) return;
    const t = setInterval(
      () => void qc.invalidateQueries({ queryKey: ['storyboard-chat', shot.id] }),
      1000,
    );
    return () => clearInterval(t);
  }, [say.isPending, qc, shot.id]);
  const length = chat.log.length;
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: ['storyboards', shot.id] });
  }, [length, busy, qc, shot.id]);
  const started = length > 0 || all.versions.length > 0;
  const board = all.versions[0];
  return (
    <BuildChat
      queue={queueOf(all)}
      queueType="picture"
      emptyQueue="Nothing queued yet. Ask for a panel in the chat, or press Draw under one."
      onOpen={(q) => `[data-job="${CSS.escape(q.key)}"]`}
      length={length}
      // Nothing is planned or drawn until they press Send.
      initialDraft={
        started || chat.blocked
          ? ''
          : `Plan the storyboard for ${shot.code} and draw the first panel.`
      }
      about={board ? `About storyboard ${board.number}` : `About ${shot.code}, ${shot.title}`}
      placeholder={
        board ? 'Say what to change, or ask for the next panel' : 'Say how the shot should play out'
      }
      busy={busy}
      locked={!!chat.blocked}
      onSend={(text, attachments) => say.mutate({ text, attachments })}
    >
      {!length && (
        <p className="m-0 text-muted">
          Work out the storyboard of {shot.code} here. The Director plans 4 or 6 panels, then draws
          them one at a time, so you can change each one before the next.
        </p>
      )}
      {chat.log.map((m, i) => {
        if (m.you)
          return (
            <div key={i} className="flex flex-col gap-1.5">
              <p className="m-0 max-w-[88%] self-end rounded-[14px_14px_4px_14px] bg-[#423a6a] px-3.5 py-2.5 [overflow-wrap:anywhere]">
                {m.text}
              </p>
              <SentAttachments files={m.attachments ?? []} />
            </div>
          );
        if (m.board) {
          const b = all.versions.find((v) => v.id === m.board);
          return b ? <Plan key={i} b={b} /> : null;
        }
        if (m.panel) {
          const { board: id, n, job_id } = m.panel;
          const from = all.versions.find((v) => v.id === id);
          // Deleted with its storyboard.
          if (!from) return null;
          const take = from.panels[n - 1]?.takes.find((t) => t.job_id === job_id);
          return <Drawn key={i} n={n} jobId={job_id} take={take} />;
        }
        return <Markdown key={i} text={m.text} />;
      })}
      {busy && <Thinking />}
      {debug && !busy && chat.id && length > 0 && <DebugPrompts key={length} buildId={chat.id} />}
      <ErrorText error={say.error} />
    </BuildChat>
  );
}

/** A storyboard as it was planned in the chat, in words. */
function Plan({ b }: { b: ShotStoryboards['versions'][number] }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line bg-[#232532] p-3">
      <span className="text-sm font-medium">
        Storyboard {b.number}, {b.panels.length} panels
      </span>
      <ol className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
        {b.panels.map((p, i) => (
          <li key={i}>
            {i + 1}. {p.caption} <span className="text-faint">{p.moment}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A panel picture in the chat, where it was asked for. */
function Drawn({ n, jobId, take }: { n: number; jobId: string; take?: Take }) {
  return (
    <figure
      data-job={jobId}
      className="m-0 flex flex-col gap-2 rounded-lg border border-line bg-[#232532] p-3"
    >
      {take?.url ? (
        <Pic
          src={take.url}
          side={1280}
          alt={`Panel ${n}`}
          className="aspect-video w-full rounded bg-[#262837] object-contain"
        />
      ) : (
        <span className="flex aspect-video w-full items-center justify-center rounded bg-[#262837] p-3 text-center text-[13px] text-muted">
          {take ? takeState(take) : 'This picture was cleaned up'}
        </span>
      )}
      <figcaption className="text-[13px] text-muted">Panel {n}</figcaption>
    </figure>
  );
}

/** The panels to draw, pick and retake, then merge into one picture. */
function Boards({
  shot,
  all,
  blocked,
  act,
}: {
  shot: Shot;
  all: ShotStoryboards;
  /** Why the shot can't have a storyboard now. */
  blocked: string | null;
  act: ReturnType<typeof useStoryboards>['act'];
}) {
  const { version } = useSearch({ strict: false }) as { version?: number };
  const navigate = useNavigate();
  const setProject = useCurrent((s) => s.setProject);
  /** The storyboard they are asked about before it is deleted. */
  const [deleting, setDeleting] = useState<string | null>(null);
  const b = all.versions.find((v) => v.number === version) ?? all.versions[0];
  const toShot = (words: string, className: string) => (
    <Link
      to="/direct"
      search={{ shot: shot.id }}
      className={className}
      // The Director works on the open project, which may be another one.
      onClick={() => setProject(shot.project_id)}
    >
      {words}
    </Link>
  );
  const header = (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex flex-col gap-1">
        <Link to="/library" search={{ show: 'storyboards' }} className="text-[13px]">
          Library, Storyboards
        </Link>
        <h1 className="m-0 text-2xl font-medium tracking-tight">
          {shot.code}, {shot.title}
        </h1>
        {b && (
          <span className="text-[13px] text-muted">
            Storyboard {b.number}. {boardState(b, all.in_use === b.id)}.
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {b && (
          <button type="button" className={btnLink} onClick={() => setDeleting(b.id)}>
            Delete storyboard
          </button>
        )}
        {toShot(`Back to ${shot.code}`, btnQuiet)}
      </div>
    </div>
  );
  if (!b)
    return (
      <section
        aria-label="Panels"
        className="flex min-w-0 flex-[999_1_560px] flex-col gap-6 px-6 pt-5 pb-6"
      >
        {header}
        <div className="flex min-h-[360px] flex-1 flex-col items-center justify-center rounded-lg bg-[#1b1d2c] p-8">
          <p className="m-0 max-w-[420px] text-center text-[17px] text-[#cfd3e5]">
            {blocked ?? 'Plan the panels in the chat. They show up here.'}
          </p>
        </div>
      </section>
    );
  const using = all.in_use === b.id;
  const merged = !!b.sheet_url && b.sheet_current;
  const left = b.panels.filter((p) => !p.picked).length;
  return (
    <section
      aria-label="Panels"
      className="flex min-w-0 flex-[999_1_560px] flex-col gap-6 px-6 pt-5 pb-6 xl:overflow-y-auto"
    >
      {header}
      {deleting === b.id && (
        <Modal
          title={`Delete storyboard ${b.number} of ${shot.code}?`}
          onClose={() => setDeleting(null)}
        >
          <p className="m-0 text-[15px] text-ink">
            Its panels and every picture drawn for them go for good. The chat, the shot and its
            prompt stay.
            {using && ` ${shot.code} follows this storyboard now, and will stop.`}
          </p>
          <ErrorText error={act.error} />
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={btnQuiet} onClick={() => setDeleting(null)}>
              Keep it
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={act.isPending}
              onClick={() =>
                act.mutate(() => api.deleteStoryboard(b.id), {
                  onSuccess: () => {
                    setDeleting(null);
                    void navigate({
                      to: '/library/storyboards/$shotId',
                      params: { shotId: shot.id },
                      search: {},
                      replace: true,
                    });
                  },
                })
              }
            >
              Delete for good
            </button>
          </div>
        </Modal>
      )}
      {blocked && <p className="m-0 text-sm text-warn">{blocked}</p>}
      {all.versions.length > 1 && (
        <div role="group" aria-label="Storyboards of this shot" className="flex flex-wrap gap-2">
          {all.versions.map((v) => (
            <Chip
              key={v.id}
              on={v.id === b.id}
              onClick={() =>
                void navigate({
                  to: '/library/storyboards/$shotId',
                  params: { shotId: shot.id },
                  search: { version: v.number },
                  replace: true,
                })
              }
            >
              Storyboard {v.number}
              {v.id === all.in_use && <span className="text-muted"> in use</span>}
            </Chip>
          ))}
        </div>
      )}
      {b.shot_changed && (
        <p className="m-0 text-sm text-warn">
          {shot.code} changed after this was drawn. Ask for a new one in the chat if this one no
          longer fits.
        </p>
      )}
      <div className="flex flex-wrap items-start gap-8">
        <ol className="m-0 grid min-w-0 flex-[999_1_520px] list-none grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-6 p-0">
          {b.panels.map((p, i) => (
            <Panel
              key={`${b.id}:${i}`}
              p={p}
              n={i + 1}
              busy={act.isPending}
              onPick={(job) => act.mutate(() => api.pickPanel(b.id, i + 1, job))}
              onDraw={(view) => act.mutate(() => api.drawPanel(b.id, i + 1, view))}
            />
          ))}
        </ol>
        <aside
          aria-label="Merged storyboard"
          className="flex flex-[1_1_280px] flex-col gap-4 rounded-xl border border-line p-6"
        >
          <h2 className="m-0 text-[15px] font-medium">Merged storyboard</h2>
          {b.sheet_url ? (
            <Pic
              src={b.sheet_url}
              side={1280}
              alt={`Storyboard ${b.number}, merged`}
              className={`w-full rounded-lg ${merged ? '' : 'opacity-50'}`}
            />
          ) : null}
          <p className="m-0 text-[13px] text-muted">
            {!merged
              ? b.sheet_url
                ? 'A panel changed since these were merged. Merge again to use it.'
                : left
                  ? 'Once every panel has a picture, merge them into one at the size H3 reads.'
                  : 'Merge the pictures you picked into one at the size H3 reads.'
              : !using
                ? `${shot.code} doesn’t follow this one.`
                : all.send && !all.send_problem
                  ? `The prompt of ${shot.code} follows this picture, and it goes to H3 with each render.`
                  : `The prompt of ${shot.code} follows this picture. It isn’t sent to H3.`}
          </p>
          {using && all.send_problem && (
            <p className="m-0 text-[13px] text-warn">{all.send_problem}</p>
          )}
          <div className="flex flex-wrap gap-2">
            {!merged ? (
              <button
                type="button"
                className={btnPrimary}
                disabled={!!left || act.isPending}
                onClick={() => act.mutate(() => api.mergeStoryboard(b.id))}
              >
                {b.sheet_url ? 'Merge again' : 'Merge into one storyboard'}
              </button>
            ) : using ? (
              <>
                {toShot(`Write the prompt in ${shot.code}`, btnPrimary)}
                <button
                  type="button"
                  className={btnLink}
                  disabled={act.isPending}
                  onClick={() =>
                    act.mutate(() => api.useStoryboard(shot.id, { storyboard_id: null }))
                  }
                >
                  Stop using it
                </button>
              </>
            ) : (
              <button
                type="button"
                className={btnPrimary}
                disabled={act.isPending}
                onClick={() =>
                  act.mutate(() => api.useStoryboard(shot.id, { storyboard_id: b.id }))
                }
              >
                Use this storyboard
              </button>
            )}
          </div>
          <ErrorText error={act.error} />
        </aside>
      </div>
    </section>
  );
}
