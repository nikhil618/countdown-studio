import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import type { Attachment, JobType } from '@studio/shared';
import { useCurrent } from '../state';
import { AttachButton, PendingAttachments, dropProps, useAttachments } from './Attachments';
import { ChatResizer } from './ChatResizer';
import { btnPrimary } from './ui';

export type QueueRow = {
  key: string;
  name: string;
  sub: string;
  state: string;
  dot: string;
  tone: string;
  pending: boolean;
  failed: boolean;
};

/** The Director beside something being built in the Library: the chat, and what it queued. */
export function BuildChat<Q extends QueueRow>({
  queue,
  queueType,
  emptyQueue,
  onOpen,
  length,
  initialDraft,
  about,
  placeholder,
  busy,
  locked = false,
  onSend,
  children,
}: {
  /** Newest first. */
  queue: Q[];
  /** Which jobs Render's queue shows from here. */
  queueType: JobType;
  emptyQueue: string;
  /** A queued row was opened; gives the message in the chat to scroll to, or null for the end. */
  onOpen: (row: Q) => string | null;
  /** How many messages there are; a new one, or Thinking, scrolls the chat to its end. */
  length: number;
  initialDraft: string;
  about: string;
  placeholder: string;
  busy: boolean;
  /** Nothing can be sent for now. */
  locked?: boolean;
  onSend: (text: string, attachments: Attachment[]) => void;
  children: ReactNode;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const [tab, setTab] = useState<'chat' | 'queue'>('chat');
  const chat = useRef<HTMLDivElement>(null);
  const chatWidth = useCurrent((s) => s.chatWidth);
  const files = useAttachments();
  const pendingCount = queue.filter((q) => q.pending).length;
  const failedCount = queue.filter((q) => q.failed).length;
  const free = !busy && !locked && !files.uploading;
  const canSend = free && (!!draft.trim() || files.attachments.length > 0);
  const send = (t: string) => {
    const attachments = files.attachments;
    const text = t.trim() || (attachments.length ? 'Here are the attached files.' : '');
    if (!text || !free) return;
    setDraft('');
    files.clear();
    onSend(text, attachments);
  };
  const openInChat = (q: Q) => {
    setTab('chat');
    const spot = onOpen(q);
    requestAnimationFrame(() => {
      const el = chat.current;
      if (!el) return;
      const at = spot === null ? null : el.querySelector<HTMLElement>(spot);
      el.scrollTop = at ? at.offsetTop - el.offsetTop - 12 : el.scrollHeight;
    });
  };
  useEffect(() => {
    if (chat.current) chat.current.scrollTop = chat.current.scrollHeight;
  }, [length, busy]);
  return (
    <section
      aria-label="Director chat"
      style={{ '--chat-w': `${chatWidth}px` } as React.CSSProperties}
      className="relative flex max-w-full min-w-0 flex-[1_1_380px] xl:min-h-0 lg:in-data-fit:min-h-0 flex-col border-r border-line bg-[#1b1d2c] xl:flex-[0_0_var(--chat-w)]"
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
        <div className="flex min-h-[360px] flex-[1_1_0] xl:min-h-0 lg:in-data-fit:min-h-0 flex-col gap-1 overflow-y-auto px-5 pt-4 pb-5">
          <p aria-live="polite" className="m-0 mb-2 text-[13px] text-muted">
            {queue.length
              ? `${pendingCount ? `${pendingCount} rendering or waiting, ` : ''}${queue.length - pendingCount - failedCount} done${failedCount ? `, ${failedCount} failed` : ''}. Newest first.`
              : ''}
          </p>
          {queue.map((q) => (
            <button
              key={q.key}
              type="button"
              onClick={() => openInChat(q)}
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
          {!queue.length && <p className="m-0 text-sm text-muted">{emptyQueue}</p>}
          {queue.length > 0 && (
            <Link
              to="/render"
              search={{ view: 'queue', type: queueType }}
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
        className="flex min-h-[360px] flex-[1_1_0] xl:min-h-0 lg:in-data-fit:min-h-0 flex-col gap-5 overflow-y-auto p-5"
      >
        {children}
      </div>
      <div className="flex flex-col gap-2.5 border-t border-line px-5 pt-3.5 pb-5">
        <div
          {...dropProps(files)}
          className="flex flex-col gap-1 rounded-[14px] border border-[#75798c] bg-ground px-3.5 pt-3 pb-2"
        >
          <label htmlFor="say" className="text-[13px] text-muted">
            {about}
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
            placeholder={placeholder}
            className="w-full resize-none border-0 bg-transparent p-0 text-[15px] leading-normal text-ink"
          />
          <PendingAttachments state={files} />
          <div className="flex items-center justify-between gap-2">
            <AttachButton state={files} disabled={busy || locked} />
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
