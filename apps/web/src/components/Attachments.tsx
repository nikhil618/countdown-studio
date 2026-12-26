import { useRef, useState } from 'react';
import { ATTACH_MIME, MAX_ATTACHMENTS, type Attachment, type AttachmentView } from '@studio/shared';
import { api } from '../api';
import { Pic } from './Pic';

const ACCEPT = [...ATTACH_MIME, '.md', '.txt', '.csv', '.json'].join(',');

type Pending = { key: string; name: string; view?: AttachmentView; error?: string };

/** Files picked for the next message: uploaded straight away, sent by hash with the text. */
export function useAttachments() {
  const [items, setItems] = useState<Pending[]>([]);
  const n = useRef(0);
  const add = (files: File[]) => {
    const room = MAX_ATTACHMENTS - items.length;
    for (const f of files.slice(0, Math.max(0, room))) {
      const key = `${++n.current}`;
      setItems((xs) => [...xs, { key, name: f.name }]);
      api.uploadAttachment(f).then(
        (view) => setItems((xs) => xs.map((x) => (x.key === key ? { ...x, view } : x))),
        (e: unknown) =>
          setItems((xs) =>
            xs.map((x) =>
              x.key === key ? { ...x, error: e instanceof Error ? e.message : 'Upload failed' } : x,
            ),
          ),
      );
    }
  };
  const ready = items.filter((x) => x.view).map((x) => x.view!);
  return {
    items,
    add,
    remove: (key: string) => setItems((xs) => xs.filter((x) => x.key !== key)),
    clear: () => setItems([]),
    uploading: items.some((x) => !x.view && !x.error),
    full: items.length >= MAX_ATTACHMENTS,
    /** What to send: only files that finished uploading. */
    attachments: ready.map((v): Attachment => ({ sha256: v.sha256, name: v.name, mime: v.mime })),
  };
}
export type AttachState = ReturnType<typeof useAttachments>;

const kb = (b: number) =>
  b >= 1024 * 1024
    ? `${(b / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(b / 1024))} KB`;

/** The paperclip button for a chat's message box. */
export function AttachButton({ state, disabled }: { state: AttachState; disabled?: boolean }) {
  const off = disabled || state.full;
  return (
    <label
      title={state.full ? `Up to ${MAX_ATTACHMENTS} files` : 'Attach pictures, PDFs or text files'}
      className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-muted hover:bg-white/5 hover:text-ink has-focus-visible:outline-2 has-focus-visible:outline-accent-soft ${off ? 'pointer-events-none opacity-45' : 'cursor-pointer'}`}
    >
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none">
        <path
          d="M21 11.5l-8.6 8.6a5.5 5.5 0 01-7.8-7.8l8.9-8.9a3.7 3.7 0 015.2 5.2l-8.9 8.9a1.8 1.8 0 01-2.6-2.6l8.2-8.2"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span className="sr-only">Attach files</span>
      <input
        type="file"
        multiple
        accept={ACCEPT}
        disabled={off}
        className="sr-only"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length) state.add(files);
        }}
      />
    </label>
  );
}

/** The files waiting to go with the next message. */
export function PendingAttachments({ state }: { state: AttachState }) {
  if (!state.items.length) return null;
  return (
    <ul aria-label="Attached files" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
      {state.items.map((x) => (
        <li
          key={x.key}
          className={`inline-flex max-w-full items-center gap-1.5 rounded-md border py-0.5 pr-0.5 pl-1.5 text-[12px] ${x.error ? 'border-warn/60 text-warn' : 'border-line text-[#cfd3e5]'}`}
        >
          {x.view?.mime.startsWith('image/') ? (
            <Pic src={x.view.url} alt="" className="size-6 rounded object-cover" />
          ) : (
            <FileIcon />
          )}
          <span className="max-w-[160px] truncate">{x.name}</span>
          <span className="text-faint">
            {x.error ? x.error : x.view ? kb(x.view.bytes) : 'Uploading…'}
          </span>
          <button
            type="button"
            aria-label={`Remove ${x.name}`}
            onClick={() => state.remove(x.key)}
            className="inline-flex size-7 items-center justify-center rounded text-muted hover:bg-white/5 hover:text-ink"
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Files that went with a sent message, shown in the bubble. */
export function SentAttachments({
  files,
}: {
  files: { name: string; mime: string; url: string }[];
}) {
  if (!files.length) return null;
  return (
    <div className="flex max-w-[88%] flex-wrap justify-end gap-1.5 self-end">
      {files.map((f) =>
        f.mime.startsWith('image/') ? (
          <a key={f.url + f.name} href={f.url} target="_blank" rel="noreferrer" title={f.name}>
            <Pic src={f.url} alt={f.name} className="h-16 max-w-[140px] rounded-md object-cover" />
          </a>
        ) : (
          <a
            key={f.url + f.name}
            href={f.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line px-2 text-[12px] text-[#cfd3e5] no-underline"
          >
            <FileIcon />
            <span className="max-w-[180px] truncate">{f.name}</span>
          </a>
        ),
      )}
    </div>
  );
}

function FileIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      className="flex-none"
    >
      <path
        d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5z M14 3v5h5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Drop files onto the message box to attach them. */
export const dropProps = (state: AttachState) => ({
  onDragOver: (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('Files')) e.preventDefault();
  },
  onDrop: (e: React.DragEvent) => {
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    e.preventDefault();
    state.add(files);
  },
  onPaste: (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    e.preventDefault();
    state.add(files);
  },
});
