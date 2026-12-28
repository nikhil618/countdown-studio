import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { create } from 'zustand';
import type { Problem, ProblemKind } from '@studio/shared';
import { api } from '../api';
import { reportPageError } from '../report';
import { useUpdate } from '../update';
import { ErrorText, btnLink, btnPrimary, btnQuiet } from './ui';

export const PROBLEM_LABEL: Record<ProblemKind, string> = {
  job_failed: 'Render failed',
  job_lost: 'Render lost',
  job_timeout: 'Render ran too long',
  pod_down: 'Pod stopped answering',
  llm_failed: 'Cloud model failed',
  backup_failed: 'Backup failed',
};

/** Where to go to deal with a problem. */
export function problemLink(kind: string): {
  to: '/render' | '/settings' | '/direct';
  hash?: string;
  label: string;
} {
  if (kind === 'pod_down') return { to: '/settings', hash: 'pods', label: 'Open pods' };
  if (kind === 'backup_failed') return { to: '/settings', hash: 'studio', label: 'Open backups' };
  if (kind === 'llm_failed') return { to: '/direct', label: 'Open Direct' };
  return { to: '/render', label: 'Open Render' };
}

const title = (p: { kind: string; shot_code: string | null }) =>
  `${PROBLEM_LABEL[p.kind as ProblemKind] ?? 'Problem'}${p.shot_code ? `, ${p.shot_code}` : ''}`;

// ---------- Live alerts ----------

type Toast = { id: string; kind: string; title: string; message: string };

export const useToasts = create<{
  toasts: Toast[];
  push: (t: Toast) => void;
  dismiss: (id: string) => void;
}>()((set) => ({
  toasts: [],
  // Keep the newest few; a batch failing at once should not fill the screen.
  push: (t) => set((s) => ({ toasts: [...s.toasts.filter((x) => x.id !== t.id), t].slice(-3) })),
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export function toastProblem(p: {
  id: string;
  kind: string;
  message: string;
  shot_code: string | null;
}) {
  useToasts.getState().push({ id: p.id, kind: p.kind, title: title(p), message: p.message });
}

const TOAST_MS = 12_000;

/** Alerts for problems as they happen, in the corner. Each one closes by itself. */
export function Toasts() {
  const { toasts, dismiss } = useToasts();
  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[min(380px,calc(100vw-2rem))] flex-col gap-2"
    >
      {toasts.map((t) => (
        <ToastCard key={t.id} toast={t} onClose={() => dismiss(t.id)} />
      ))}
    </div>
  );
}

function ToastCard({ toast, onClose }: { toast: Toast; onClose: () => void }) {
  const [hover, setHover] = useState(false);
  useEffect(() => {
    if (hover) return;
    const t = setTimeout(onClose, TOAST_MS);
    return () => clearTimeout(t);
  }, [hover, onClose]);
  const link = problemLink(toast.kind);
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      className="pointer-events-auto flex animate-[arrive_.25s_ease-out] flex-col gap-1 rounded-xl border border-warn/40 bg-[#232532] p-3.5 shadow-lg"
    >
      <div className="flex items-start gap-2">
        <p className="m-0 flex-1 text-sm font-medium text-warn">{toast.title}</p>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="-mt-1 -mr-1 inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-white/5 hover:text-ink"
        >
          ×
        </button>
      </div>
      <p className="m-0 line-clamp-3 text-[13px] text-ink">{toast.message}</p>
      <Link to={link.to} hash={link.hash} onClick={onClose} className="text-[13px]">
        {link.label}
      </Link>
    </div>
  );
}

// ---------- The problems list ----------

const when = (iso: string) => {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString(
    undefined,
    today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' },
  );
};

/** The bell in the top bar: how many problems you haven't seen, and the list. */
export function ProblemsButton() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const q = useQuery({ queryKey: ['problems'], queryFn: () => api.problems({ limit: 50 }) });
  const seen = useMutation({
    mutationFn: (ids?: string[]) => api.markProblemsSeen(ids),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['problems'] }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteProblem(id),
    onSettled: () => qc.invalidateQueries({ queryKey: ['problems'] }),
  });
  const clear = useMutation({
    mutationFn: () => api.clearProblems(),
    onSettled: () => {
      setConfirmClear(false);
      void qc.invalidateQueries({ queryKey: ['problems'] });
    },
  });
  const [confirmClear, setConfirmClear] = useState(false);
  const unseen = q.data?.unseen ?? 0;
  const count = q.data?.items.length ?? 0;

  useEffect(() => {
    if (!open) return;
    const close = () => {
      setOpen(false);
      setConfirmClear(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    const onClick = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={unseen ? `Problems, ${unseen} new` : 'Problems'}
        onClick={() => {
          setOpen((o) => !o);
          setConfirmClear(false);
        }}
        className={`inline-flex min-h-9 items-center gap-2 rounded-lg border px-3 text-[13px] ${
          unseen ? 'border-warn/50 text-warn' : 'border-line text-muted'
        } bg-transparent hover:bg-white/5`}
      >
        <BellIcon />
        {unseen ? `${unseen} new` : 'Problems'}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Problems"
          className="absolute top-full right-0 z-40 mt-2 flex max-h-[70vh] w-[min(440px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-line bg-[#232532] shadow-xl"
        >
          <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
            <h2 className="m-0 flex-1 text-[15px] font-medium">Problems</h2>
            {unseen > 0 && (
              <button
                type="button"
                className={btnLink}
                disabled={seen.isPending}
                onClick={() => seen.mutate(undefined)}
              >
                Mark all as seen
              </button>
            )}
            {count > 0 && !confirmClear && (
              <button type="button" className={btnLink} onClick={() => setConfirmClear(true)}>
                Clear all
              </button>
            )}
          </div>
          {confirmClear && (
            <div
              role="group"
              aria-label="Clear all problems"
              className="flex flex-wrap items-center gap-2 border-b border-line bg-warn/10 px-4 py-2.5"
            >
              <p className="m-0 flex-1 text-[13px] text-ink">
                Delete every problem in the list? This can’t be undone.
              </p>
              <button
                type="button"
                className={btnQuiet}
                disabled={clear.isPending}
                onClick={() => clear.mutate()}
              >
                Delete all
              </button>
              <button type="button" className={btnLink} onClick={() => setConfirmClear(false)}>
                Keep them
              </button>
            </div>
          )}
          <ErrorText error={remove.error ?? clear.error} />
          <ul className="m-0 flex list-none flex-col overflow-y-auto p-0">
            {q.data?.items.length === 0 && (
              <li className="px-4 py-6 text-sm text-muted">
                Nothing has gone wrong. Failed renders, pods that stop answering, cloud model errors
                and failed backups show up here.
              </li>
            )}
            {q.data?.items.map((p) => (
              <ProblemItem
                key={p.id}
                p={p}
                onOpen={() => {
                  if (!p.seen) seen.mutate([p.id]);
                  setOpen(false);
                }}
                onDelete={() => remove.mutate(p.id)}
                deleting={remove.isPending && remove.variables === p.id}
              />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ProblemItem({
  p,
  onOpen,
  onDelete,
  deleting,
}: {
  p: Problem;
  onOpen: () => void;
  onDelete: () => void;
  deleting: boolean;
}) {
  const link = problemLink(p.kind);
  return (
    <li className="flex flex-col gap-1 border-b border-line px-4 py-3 last:border-b-0">
      <div className="flex items-baseline gap-2">
        {!p.seen && <span aria-label="New" className="size-2 shrink-0 rounded-full bg-warn" />}
        <p className={`m-0 flex-1 text-sm font-medium ${p.seen ? 'text-ink' : 'text-warn'}`}>
          {title(p)}
        </p>
        <time dateTime={p.at} className="shrink-0 text-[12px] text-faint">
          {when(p.at)}
        </time>
        <button
          type="button"
          aria-label={`Delete ${title(p)}`}
          title="Delete"
          disabled={deleting}
          onClick={onDelete}
          className="-my-1 -mr-2 inline-flex size-8 shrink-0 items-center justify-center self-center rounded-lg text-muted hover:bg-white/5 hover:text-ink disabled:opacity-45"
        >
          ×
        </button>
      </div>
      <p className="m-0 text-[13px] break-words text-muted">{p.message}</p>
      <Link to={link.to} hash={link.hash} onClick={onOpen} className="text-[13px]">
        {link.label}
      </Link>
    </li>
  );
}

function BellIcon() {
  return (
    <svg
      aria-hidden
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

// ---------- When the studio stops answering, or a screen breaks ----------

/** A strip under the top bar once the studio was updated under this page. */
export function UpdateBanner() {
  if (!useUpdate((s) => s.updated)) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 border-b border-accent/40 bg-accent/10 px-6 py-2 text-sm"
    >
      <span>
        The studio was updated. Save anything you’re typing, then reload this page. Until then, some
        screens may not load.
      </span>
      <button type="button" className={btnQuiet} onClick={() => location.reload()}>
        Reload
      </button>
    </div>
  );
}

/** A strip under the top bar while the studio's API doesn't answer. */
export function OfflineBanner() {
  const health = useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 15_000 });
  if (!health.isError) return null;
  return (
    <div role="alert" className="border-b border-warn/40 bg-warn/10 px-6 py-2 text-sm text-warn">
      The studio isn’t answering. Check the window where it runs, or start it again. Your work is
      saved; renders on pods carry on and are picked up when it’s back.
    </div>
  );
}

/** Shown in place of a screen that broke, with the top bar still there. */
export function CrashScreen({ error: raw, reset }: ErrorComponentProps) {
  const router = useRouter();
  const error = raw instanceof Error ? raw : new Error(String(raw));
  const [copied, setCopied] = useState(false);
  const updated = useUpdate((s) => s.updated);
  useEffect(() => {
    if (!useUpdate.getState().updated) reportPageError(raw);
  }, [raw]);
  const details = `${error.name}: ${error.message}\n${error.stack ?? ''}\nat ${typeof location !== 'undefined' ? location.pathname : ''}`;
  return (
    <main className="mx-auto box-border flex w-full max-w-[720px] flex-col gap-4 px-6 pt-12 pb-12">
      <h1 className="m-0 text-2xl font-medium tracking-tight">This screen hit a problem</h1>
      <p className="m-0 text-[15px] text-muted">
        {updated
          ? 'The studio was updated while this page was open. Nothing you saved is lost. Reload to go on.'
          : 'Nothing you saved is lost. Try again, or go to another screen. If it keeps happening, copy the details and pass them on.'}
      </p>
      <p
        role="alert"
        className="m-0 rounded-lg border border-line bg-[#232532] p-3 font-mono text-[13px] break-words text-warn"
      >
        {error.message}
      </p>
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          className={btnPrimary}
          onClick={() => {
            if (updated) return location.reload();
            reset();
            void router.invalidate();
          }}
        >
          {updated ? 'Reload' : 'Try again'}
        </button>
        <Link to="/" className={btnQuiet}>
          Go to projects
        </Link>
        <button
          type="button"
          className={btnLink}
          onClick={() => {
            void navigator.clipboard?.writeText(details).then(() => setCopied(true));
          }}
        >
          {copied ? 'Copied' : 'Copy the details'}
        </button>
      </div>
    </main>
  );
}
