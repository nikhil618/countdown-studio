import type Anthropic from '@anthropic-ai/sdk';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type {
  AssetNeed,
  Attachment,
  ChatEvent,
  ChatHistory,
  ChatStep,
  ChatTurn,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { chatMessages, llmCalls, projects } from '../db/schema.js';
import { conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { attachmentBlock } from '../lib/attachments.js';
import { systemPrompt } from '../store/prompts.js';
import { getShot } from '../store/shots.js';
import { callModel, describeLlmError, textOf, type BetaMessage } from './call.js';
import { listProposals, takeDecisions } from './proposals.js';
import { getLlmSettings, type ClientFactory } from './settings.js';
import { standing } from './standing.js';
import { runTool, toolParams } from './tools.js';

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;
type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type Row = typeof chatMessages.$inferSelect;

/** Above this many input tokens in one call, older chat is summarized before the next turn. */
export const COMPACT_AT = 300_000;
const MAX_TOKENS = 32_000;

export type DirectorDeps = { db: Db; llm: ClientFactory; kick: () => void };

/** One of a project's Director chats: a shot's own, or null for Whole film. */
export type ChatId = string | null;

type Run = {
  turnId: string;
  chat: ChatId;
  abort: AbortController;
  events: ChatEvent[];
  listeners: Set<(e: ChatEvent) => void>;
  done: Promise<void>;
};
/** By project: the Director answers in one of its chats at a time. */
const runs = new Map<string, Run>();

export const currentRun = (projectId: string, chat: ChatId) => {
  const r = runs.get(projectId);
  return r?.chat === chat ? r : undefined;
};
export const isRunning = (projectId: string, chat: ChatId) => !!currentRun(projectId, chat);
/** Is the Director answering in any of the project's chats? */
export const isAnswering = (projectId: string) => runs.has(projectId);

function save(
  db: Db,
  r: {
    projectId: string;
    chat: ChatId;
    turnId: string;
    role: string;
    content: unknown[];
    shotId?: string | null;
  },
) {
  db.insert(chatMessages)
    .values({
      projectId: r.projectId,
      chatShotId: r.chat,
      turnId: r.turnId,
      role: r.role,
      content: r.content,
      shotId: r.shotId ?? null,
      createdAt: now(),
    })
    .run();
}

const inChat = (projectId: string, chat: ChatId) =>
  and(
    eq(chatMessages.projectId, projectId),
    chat ? eq(chatMessages.chatShotId, chat) : isNull(chatMessages.chatShotId),
  );

const rows = (db: Db, projectId: string, chat: ChatId) =>
  db.select().from(chatMessages).where(inChat(projectId, chat)).orderBy(asc(chatMessages.id)).all();

/**
 * The message list for the API from the stored chat: summaries go in front of the next user
 * message, consecutive user messages merge, and a tool call left without a result (a crash or
 * a stop) gets one, so the history is always valid. Stored content is never rewritten.
 */
export function buildMessages(all: Row[]): MessageParam[] {
  const out: MessageParam[] = [];
  let prefix: Block[] = [];
  let pending: string[] = [];
  const live = all.filter((x) => !x.archived);
  const start = live.findLastIndex((x) => x.role === 'system');
  const resultsFor = (ids: string[]): Block[] =>
    ids.map((id) => ({
      type: 'tool_result',
      tool_use_id: id,
      is_error: true,
      content: 'Not run: the turn stopped.',
    }));
  for (const [i, r] of live.entries()) {
    if (['note', 'steps', 'fresh', 'system'].includes(r.role)) continue;
    // Newer instructions already hold what an update before them said.
    if (r.role === 'update' && i < start) continue;
    const content = (r.content as Block[]).filter((b) => (b.type as string) !== 'vars');
    if (r.role === 'summary') {
      prefix.push(...content);
      continue;
    }
    if (r.role === 'user' || r.role === 'update') {
      const answered = new Set(
        content
          .filter((b) => b.type === 'tool_result')
          .map((b) => (b as { tool_use_id: string }).tool_use_id),
      );
      const missing = pending.filter((id) => !answered.has(id));
      pending = [];
      const blocks = [...resultsFor(missing), ...prefix, ...content];
      prefix = [];
      const last = out.at(-1);
      if (last?.role === 'user') (last.content as Block[]).push(...blocks);
      else out.push({ role: 'user', content: blocks });
      continue;
    }
    if (pending.length) out.push({ role: 'user', content: resultsFor(pending) });
    if (out.at(-1)?.role !== 'user') continue; // An assistant message can't open the chat.
    out.push({ role: 'assistant', content });
    pending = content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id);
  }
  // Tool results must come before any text in a user message.
  for (const m of out) {
    if (m.role !== 'user') continue;
    const c = m.content as Block[];
    m.content = [
      ...c.filter((b) => b.type === 'tool_result'),
      ...c.filter((b) => b.type !== 'tool_result'),
    ];
  }
  return out;
}

/** Starts a Director turn in the background. It keeps going if the client disconnects. */
export function startTurn(
  deps: DirectorDeps,
  projectId: string,
  text: string,
  opts: { chat?: ChatId; shotId?: string; attachments?: Attachment[] } = {},
): Run {
  const { chat = null, attachments = [] } = opts;
  // A shot's chat is always about that shot, whatever is on screen.
  const shotId = chat ?? opts.shotId;
  const { db } = deps;
  if (!db.select().from(projects).where(eq(projects.id, projectId)).get())
    throw notFound('Project');
  if (shotId && getShot(db, shotId).project_id !== projectId) throw notFound('Shot');
  if (runs.has(projectId)) {
    throw conflict({
      code: 'CHAT_BUSY',
      message: 'The Director is still working on the last message.',
    });
  }
  const run: Run = {
    turnId: newId('turn'),
    chat,
    abort: new AbortController(),
    events: [],
    listeners: new Set(),
    done: Promise.resolve(),
  };
  runs.set(projectId, run);
  const emit = (e: ChatEvent) => {
    run.events.push(e);
    for (const l of run.listeners) l(e);
  };
  emit({ type: 'turn', turn_id: run.turnId });
  run.done = runTurn(deps, run, emit, projectId, text, shotId, attachments)
    .catch((e: unknown) => emit({ type: 'error', message: describeLlmError(e) }))
    .finally(() => runs.delete(projectId));
  return run;
}

async function runTurn(
  deps: DirectorDeps,
  run: Run,
  emit: (e: ChatEvent) => void,
  projectId: string,
  text: string,
  shotId?: string,
  attachments: Attachment[] = [],
) {
  const { db } = deps;
  const settings = getLlmSettings(db);
  const { chat } = run;
  const where = { projectId, chat, turnId: run.turnId };
  const purpose = chat ? 'director_shot' : 'director';
  /** The chat's instructions. What changed in the film since the last call is saved in the chat. */
  const instructions = () => {
    const s = standing(db, purpose, { projectId, shotId }, rows(db, projectId, chat));
    if (s.add) save(db, { ...where, ...s.add, shotId });
    return s;
  };
  const turnIds = new Set(rows(db, projectId, chat).map((r) => r.turnId));
  const decisions = takeDecisions(db, projectId, turnIds);
  // Before what the filmmaker says, so their words stay last.
  instructions();
  const shotLine = shotId && !chat ? `[On screen: ${getShot(db, shotId).code}]\n` : '';
  save(db, {
    ...where,
    role: 'user',
    content: [
      ...(decisions ? [{ type: 'text', text: decisions }] : []),
      { type: 'text', text: shotLine + text },
      ...attachments.map(attachmentBlock),
    ],
    shotId,
  });

  const call = {
    db,
    llm: deps.llm,
    settings,
    projectId,
    shotId,
    turnId: run.turnId,
    signal: run.abort.signal,
  };
  let steps = 0;
  const asked: AssetNeed[] = [];
  const added = new Set<string>();
  let lastInput = 0;
  let note: string | null = null;
  try {
    for (;;) {
      const sys = instructions();
      const out = steps >= settings.max_steps;
      let msg: BetaMessage;
      try {
        msg = await callModel(
          {
            ...call,
            purpose,
            promptVersion: sys.version,
            onText: (t) => emit({ type: 'text', text: t }),
          },
          {
            max_tokens: MAX_TOKENS,
            system: sys.text,
            tools: toolParams(!!chat),
            ...(out && { tool_choice: { type: 'none' } }),
            messages: buildMessages(rows(db, projectId, chat)),
          },
        );
      } catch (e) {
        note = describeLlmError(e);
        break;
      }
      const u = msg.usage;
      lastInput =
        u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

      if (msg.stop_reason === 'refusal') {
        // Leave the declined exchange out of what the model sees next time.
        db.update(chatMessages)
          .set({ archived: true })
          .where(and(eq(chatMessages.projectId, projectId), eq(chatMessages.turnId, run.turnId)))
          .run();
        note = 'The model declined this request.';
        break;
      }
      let content = msg.content as unknown as Block[];
      if (msg.stop_reason === 'max_tokens') {
        // A tool call cut off mid-way can't run; keep the text.
        content = content.filter((b) => b.type !== 'tool_use');
        note = 'The reply was cut off.';
      }
      if (content.length) save(db, { ...where, role: 'assistant', content, shotId });
      if (msg.stop_reason !== 'tool_use') break;

      steps += 1;
      const results: Block[] = [];
      const done: (ChatStep & { id: string })[] = [];
      for (const b of content) {
        if (b.type !== 'tool_use') continue;
        if (run.abort.signal.aborted) {
          results.push({
            type: 'tool_result',
            tool_use_id: b.id,
            is_error: true,
            content: 'Stopped by the filmmaker.',
          });
          continue;
        }
        if (out) {
          results.push({
            type: 'tool_result',
            tool_use_id: b.id,
            is_error: true,
            content: 'Step limit reached for this turn. Tell the filmmaker where you got to.',
          });
          continue;
        }
        let r: Awaited<ReturnType<typeof runTool>>;
        try {
          r = await runTool(
            {
              db,
              projectId,
              turnId: run.turnId,
              toolUseId: b.id,
              onlyShotId: chat,
              asked,
              added,
              call,
              kick: deps.kick,
              onProposal: (proposal) => emit({ type: 'proposal', proposal }),
              onShotsChanged: () => emit({ type: 'shots_changed' }),
            },
            b.name,
            b.input,
          );
        } catch (e) {
          r = { result: `Failed: ${describeLlmError(e)}`, label: `Tried ${b.name}`, ok: false };
        }
        asked.push(...(r.needs ?? []));
        const step: ChatStep = {
          tool: b.name,
          label: r.label,
          ok: r.ok,
          ...(r.needs && { needs: r.needs }),
          ...(r.checked && { checked: r.checked }),
        };
        emit({ type: 'step', step });
        done.push({ id: b.id, ...step });
        results.push({
          type: 'tool_result',
          tool_use_id: b.id,
          content: r.result,
          ...(!r.ok && { is_error: true }),
        });
      }
      save(db, { ...where, role: 'user', content: results, shotId });
      if (done.length) save(db, { ...where, role: 'steps', content: done });
      if (run.abort.signal.aborted) {
        note = 'Stopped.';
        break;
      }
    }
  } finally {
    if (note)
      save(db, {
        ...where,
        role: 'note',
        content: [{ type: 'text', text: note }],
      });
    emit({ type: 'done', note });
  }
  if (lastInput > COMPACT_AT) await compactChat(deps, projectId, chat).catch(() => {});
}

export function cancelTurn(projectId: string) {
  const r = runs.get(projectId);
  r?.abort.abort();
  return { running: !!r };
}

// ---------- History for the screen ----------

const stepLabel = (b: { name: string }) => b.name.replaceAll('_', ' ');

/** What a chat is called on screen: a shot's code, or Whole film. */
const chatName = (db: Db, chat: ChatId) => {
  if (!chat) return 'Whole film';
  try {
    return getShot(db, chat).code;
  } catch {
    return 'another chat'; // The shot was deleted while the Director was answering in it.
  }
};

/** Checks a chat named in a request: its project exists, and its shot is in it. */
export function checkChat(db: Db, projectId: string, shotId?: string): ChatId {
  if (!db.select().from(projects).where(eq(projects.id, projectId)).get())
    throw notFound('Project');
  if (shotId && getShot(db, shotId).project_id !== projectId) throw notFound('Shot');
  return shotId ?? null;
}

/**
 * Start fresh: the Director stops seeing the chat so far. The messages stay on screen, and the
 * shots keep everything saved on them.
 */
export function startFresh(db: Db, projectId: string, chat: ChatId) {
  const live = rows(db, projectId, chat).filter((r) => !r.archived);
  if (!live.length) return { cleared: 0 };
  // Decisions on suggestions it no longer remembers aren't news to it.
  takeDecisions(db, projectId, new Set(live.map((r) => r.turnId)));
  db.update(chatMessages).set({ archived: true }).where(inChat(projectId, chat)).run();
  db.insert(chatMessages)
    .values({
      projectId,
      chatShotId: chat,
      turnId: 'fresh',
      role: 'fresh',
      content: [],
      archived: true,
      createdAt: now(),
    })
    .run();
  return { cleared: new Set(live.map((r) => r.turnId)).size };
}

export function chatHistory(db: Db, projectId: string, chat: ChatId): ChatHistory {
  if (!db.select().from(projects).where(eq(projects.id, projectId)).get())
    throw notFound('Project');
  const all = rows(db, projectId, chat);
  const props = listProposals(db, projectId);
  const turns = new Map<string, ChatTurn>();
  const labels = new Map<string, ChatStep>();
  const shown = (r: Row) => !['summary', 'steps', 'fresh', 'system', 'update'].includes(r.role);
  let lastSummary = -1;
  let freshAfter: string | null = null;
  let freshAt: string | null = null;
  all.forEach((r, i) => {
    if (r.role === 'summary' || r.role === 'fresh') lastSummary = i;
    if (r.role === 'fresh') {
      freshAfter = all.slice(0, i).findLast(shown)?.turnId ?? null;
      freshAt = r.createdAt;
    }
    if (r.role === 'steps')
      for (const st of r.content as (ChatStep & { id: string })[]) labels.set(st.id, st);
  });
  all.forEach((r, i) => {
    if (!shown(r)) return;
    let t = turns.get(r.turnId);
    if (!t) {
      t = {
        turn_id: r.turnId,
        user: '',
        attachments: [],
        shot_id: r.shotId,
        reply: '',
        steps: [],
        proposals: props.filter((p) => p.turn_id === r.turnId),
        note: null,
        created_at: r.createdAt,
        compacted: i < lastSummary,
      };
      turns.set(r.turnId, t);
    }
    const blocks = r.content as Block[];
    if (r.role === 'note')
      t.note = textOf({ content: blocks as { type: string; text?: string }[] });
    else if (r.role === 'user') {
      const texts = blocks
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text);
      if (!t.attachments.length)
        t.attachments = blocks
          .filter((b) => (b.type as string) === 'attachment')
          .map((b) => {
            const a = b as unknown as Attachment;
            return { sha256: a.sha256, name: a.name, mime: a.mime, url: `/api/files/${a.sha256}` };
          });
      if (texts.length && !t.user) {
        // The last text is what they typed; strip the on-screen marker.
        t.user = texts.at(-1)!.replace(/^\[On screen: [^\]]+\]\n/, '');
      }
    } else if (r.role === 'assistant') {
      for (const b of blocks) {
        if (b.type === 'text' && b.text.trim()) t.reply += (t.reply ? '\n\n' : '') + b.text.trim();
        if (b.type === 'tool_use') {
          const l = labels.get(b.id);
          t.steps.push({
            tool: b.name,
            label: l?.label ?? `Tried ${stepLabel(b)}`,
            ok: l?.ok ?? false,
            ...(l?.needs && { needs: l.needs }),
            ...(l?.checked && { checked: l.checked }),
          });
        }
      }
    }
  });
  const tokens = db
    .select({
      input: sql<number>`coalesce(sum(${llmCalls.inputTokens} + ${llmCalls.cacheReadTokens} + ${llmCalls.cacheWriteTokens}), 0)`,
      output: sql<number>`coalesce(sum(${llmCalls.outputTokens}), 0)`,
    })
    .from(llmCalls)
    .where(chat ? eq(llmCalls.shotId, chat) : eq(llmCalls.projectId, projectId))
    .get()!;
  const run = runs.get(projectId);
  return {
    turns: [...turns.values()],
    running: run?.chat === chat,
    busy_in: run && run.chat !== chat ? chatName(db, run.chat) : null,
    fresh_after: freshAfter,
    fresh_at: freshAt,
    tokens,
  };
}

// ---------- Compaction ----------

/** Summarizes the chat so far; the model then sees the summary instead of the older turns. */
export async function compactChat(deps: DirectorDeps, projectId: string, chat: ChatId) {
  const { db } = deps;
  const live = rows(db, projectId, chat).filter((r) => !r.archived);
  if (!live.length) return { compacted: 0 };
  const transcript = live
    // The chat starts over with new instructions, which hold the film as it is then.
    .filter((r) => r.role !== 'system' && r.role !== 'update')
    .map((r) => {
      const blocks = r.content as Block[];
      const parts = blocks.flatMap((b) => {
        if (b.type === 'text') return [b.text];
        if (b.type === 'tool_use')
          return [`(used ${b.name}: ${JSON.stringify(b.input).slice(0, 400)})`];
        if (b.type === 'tool_result') {
          const c = typeof b.content === 'string' ? b.content : '';
          return [`(result: ${c.slice(0, 400)})`];
        }
        return [];
      });
      const who =
        { user: 'Filmmaker', assistant: 'Director', summary: 'Earlier summary', note: 'Note' }[
          r.role
        ] ?? r.role;
      return parts.length ? `${who}: ${parts.join('\n')}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
  const sys = systemPrompt(db, 'compaction', { projectId, extra: { 'chat.history': transcript } });
  const msg = await callModel(
    {
      db,
      llm: deps.llm,
      settings: getLlmSettings(db),
      purpose: 'compaction',
      promptVersion: sys.version,
      projectId,
    },
    {
      max_tokens: 8000,
      system: sys.text,
      messages: [{ role: 'user', content: 'Write the summary now.' }],
    },
  );
  const summary = textOf(msg).trim();
  if (msg.stop_reason === 'refusal' || !summary)
    throw conflict({ code: 'COMPACT_FAILED', message: 'The summary could not be written.' });
  db.transaction((tx) => {
    for (const r of live)
      tx.update(chatMessages).set({ archived: true }).where(eq(chatMessages.id, r.id)).run();
    tx.insert(chatMessages)
      .values({
        projectId,
        chatShotId: chat,
        turnId: 'summary',
        role: 'summary',
        content: [{ type: 'text', text: `Summary of the chat so far:\n${summary}` }],
        createdAt: now(),
      })
      .run();
  });
  return { compacted: new Set(live.filter((r) => r.role !== 'summary').map((r) => r.turnId)).size };
}
