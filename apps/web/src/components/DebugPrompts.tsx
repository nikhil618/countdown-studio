import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { PromptPurpose, type LlmDebugCall } from '@studio/shared';
import { api } from '../api';
import { ErrorText } from './ui';

const JOB: Record<string, string> = {
  director: 'Director',
  shot_prompt: 'Shot prompt writer',
  asset_character: 'Asset builder, character',
  asset_scene: 'Asset builder, scene',
  asset_prop: 'Asset builder, prop',
  storyboard: 'Storyboard builder',
  story_analysis: 'Story analysis',
  shot_assist: 'Shot assist',
  scene_cards: 'Card writer',
  import_sort: 'Import sorter',
  blockout: 'Blockout writer',
  compaction: 'Chat summary',
};
const ROLE: Record<string, string> = { user: 'User', assistant: 'Assistant' };

const n = (x: number) => x.toLocaleString('en-US');
const pre =
  'm-0 max-h-[260px] overflow-auto rounded-md bg-[#232532] px-3 py-2.5 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap text-[#cfd3e5] [overflow-wrap:anywhere]';

/** Everything one call sent, as plain text, for the clipboard. */
export function debugText(c: LlmDebugCall) {
  return [
    `SYSTEM\n${c.system}`,
    ...c.messages.map((m) => `${(ROLE[m.role] ?? m.role).toUpperCase()}\n${m.text}`),
  ].join('\n\n');
}

function Call({ c, i, of }: { c: LlmDebugCall; i: number; of: number }) {
  const [copied, setCopied] = useState(false);
  const [all, setAll] = useState(false);
  const job = PromptPurpose.safeParse(c.purpose);
  // Long chats: the newest messages are what changed; older ones stay one click away.
  const msgs = all ? c.messages : c.messages.slice(-2);
  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-dashed border-[#595d6c] bg-[#1b1d2c] p-3">
      {of > 1 && (
        <span className="text-[12px] text-faint">
          Model call {i + 1} of {of}
        </span>
      )}
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1 text-[13px] leading-[1.45]">
        <dt className="text-muted">Job</dt>
        <dd className="m-0">{JOB[c.purpose] ?? c.purpose}</dd>
        <dt className="text-muted">Prompt</dt>
        <dd className="m-0">
          {c.prompt_version === 0 ? 'Built-in' : `Version ${c.prompt_version}`}
        </dd>
        <dt className="text-muted">Model</dt>
        <dd className="m-0 font-mono">{c.model}</dd>
        <dt className="text-muted">Tokens</dt>
        <dd className="m-0 tabular-nums">
          {n(c.input_tokens)} in, {n(c.output_tokens)} out
        </dd>
        {c.tools.length > 0 && (
          <>
            <dt className="text-muted">Tools</dt>
            <dd className="m-0 font-mono text-[12px]">{c.tools.join(', ')}</dd>
          </>
        )}
      </dl>
      {c.error && <p className="m-0 text-[13px] text-warn">{c.error}</p>}
      <span className="text-[12px] font-medium text-muted">System prompt</span>
      <pre className={pre}>{c.system}</pre>
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-medium text-muted">
          Messages sent ({c.messages.length})
        </span>
        {c.messages.length > 2 && (
          <button
            type="button"
            className="min-h-8 text-[12px] text-accent"
            onClick={() => setAll((x) => !x)}
          >
            {all ? 'Show the last 2' : `Show all ${c.messages.length}`}
          </button>
        )}
      </div>
      {msgs.map((m, k) => (
        <div key={k} className="flex flex-col gap-1">
          <span className="text-[12px] text-faint">{ROLE[m.role] ?? m.role}</span>
          <pre className={pre}>{m.text || '(empty)'}</pre>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
        <button
          type="button"
          className="min-h-9 rounded-md border border-accent-strong px-2.5 text-[13px] text-ink"
          onClick={() => {
            void navigator.clipboard?.writeText(debugText(c)).then(() => setCopied(true));
          }}
        >
          {copied ? 'Copied' : 'Copy prompt'}
        </button>
        {job.success && (
          <Link
            to="/prompts"
            search={{ job: job.data }}
            className="inline-flex min-h-9 items-center"
          >
            Edit this prompt
          </Link>
        )}
      </div>
    </div>
  );
}

/**
 * "Debug: prompts" under a reply: the exact system prompt and messages each model call sent.
 * Shown only while debug mode is on in Settings.
 */
export function DebugPrompts({ turnId, buildId }: { turnId?: string; buildId?: string }) {
  const [open, setOpen] = useState(false);
  const calls = useQuery({
    queryKey: ['debug', turnId ?? '', buildId ?? ''],
    queryFn: () => api.debugCalls({ turn_id: turnId, build_id: buildId }),
    enabled: open,
  });
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex min-h-8 items-center gap-1.5 self-start rounded-md border border-line px-2.5 font-mono text-[12px] text-muted"
      >
        <svg
          aria-hidden="true"
          width="10"
          height="10"
          viewBox="0 0 10 10"
          className={open ? 'rotate-90' : ''}
        >
          <path
            d="M3 1.5l3.5 3.5L3 8.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
        Debug: prompts sent
      </button>
      {open && (
        <>
          {calls.data?.length === 0 && (
            <p className="m-0 text-[13px] text-muted">
              Nothing was kept for this reply. Prompts are kept only while debug mode is on.
            </p>
          )}
          {calls.data?.map((c, i) => (
            <Call key={c.id} c={c} i={i} of={calls.data.length} />
          ))}
          <ErrorText error={calls.error} />
        </>
      )}
    </div>
  );
}
