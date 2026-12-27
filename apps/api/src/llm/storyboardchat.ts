import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  MAX_PANELS,
  PanelCount,
  type Attachment,
  type Shot,
  type StoryboardChat,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { storyboardChats } from '../db/schema.js';
import { badRequest, conflict, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { guideBrief } from '../store/blockouts.js';
import { systemPrompt } from '../store/prompts.js';
import { getShot } from '../store/shots.js';
import { storyboardRows } from '../store/storyboards.js';
import { getLlmSettings, type ClientFactory } from './settings.js';
import { drawOnePanel, planStoryboard, rewordPanel, storyboardBlock } from './storyboard.js';
import {
  toolChat,
  toolSchema,
  withUserMessage,
  type MessageParam,
  type ToolParam,
} from './toolchat.js';

type Deps = { db: Db; llm: ClientFactory; kick: () => void };
type Entry = StoryboardChat['log'][number];

/** Enough to plan, draw every panel and answer. */
const MAX_STEPS = 8;
const busy = new Set<string>();
/** Is the Director still answering about this shot's storyboard? */
export const boardChatBusy = (shotId: string) => busy.has(shotId);

export const boardChatRow = (db: Db, shotId: string) =>
  db.select().from(storyboardChats).where(eq(storyboardChats.shotId, shotId)).get();

export function boardChat(db: Db, shotId: string): StoryboardChat {
  const shot = getShot(db, shotId);
  const r = boardChatRow(db, shotId);
  return {
    id: r?.id ?? null,
    shot_id: shotId,
    log: r?.log ?? [],
    running: busy.has(shotId),
    blocked: storyboardBlock(db, shot) ?? null,
  };
}

const Panel = z.object({
  moment: z.string().trim().min(1).max(60).describe('When it is, like "0 s" or "3 to 5 s"'),
  caption: z.string().trim().min(1).max(120).describe('Up to eight words on what happens'),
  view: z.string().trim().min(1).max(4000).describe('What the finished frame shows'),
});
const PlanPanels = z.object({
  panels: z
    .array(Panel)
    .refine((p) => PanelCount.safeParse(p.length).success, 'Give exactly 4 or 6 panels'),
});
const Which = z.number().int().min(1).max(MAX_PANELS);
const DrawPanel = z.object({
  panel: Which,
  view: Panel.shape.view
    .optional()
    .describe("The panel's whole new view, only when it changes. Left out, its words stay"),
});
const RewordPanel = Panel.partial().extend({ panel: Which });

const TOOLS: ToolParam[] = [
  {
    name: 'plan_panels',
    description:
      'Starts a new storyboard with 4 or 6 panels in words. Nothing is drawn. The one before it is kept as an earlier version, with its pictures. To change one panel, use reword_panel or draw_panel.',
    input_schema: toolSchema(PlanPanels),
  },
  {
    name: 'reword_panel',
    description:
      'Changes the words of one panel without drawing it. Give only the fields that change, each one whole.',
    input_schema: toolSchema(RewordPanel),
  },
  {
    name: 'draw_panel',
    description:
      'Draws one panel on the pods, for the first time or again. Every take is kept and the newest is used; the filmmaker can go back to an earlier one.',
    input_schema: toolSchema(DrawPanel),
  },
];

/** One message about a shot's storyboard; the answer may plan, reword or draw panels. */
export async function boardMessage(
  deps: Deps,
  shotId: string,
  text: string,
  attachments: Attachment[],
): Promise<StoryboardChat> {
  const { db } = deps;
  const shot = getShot(db, shotId);
  const block = storyboardBlock(db, shot);
  if (block) throw badRequest({ code: 'NO_STORYBOARD', message: block });
  if (busy.has(shotId))
    throw conflict({ code: 'CHAT_BUSY', message: 'Still answering the last message.' });
  busy.add(shotId);
  try {
    const at = now();
    db.insert(storyboardChats)
      .values({
        ...{ id: newId('bchat'), shotId, messages: [], log: [] },
        ...{ createdAt: at, updatedAt: at },
      })
      .onConflictDoNothing()
      .run();
    const r = boardChatRow(db, shotId)!;
    const save = (messages: MessageParam[] | null, ...add: Entry[]) =>
      db
        .update(storyboardChats)
        .set({
          ...(messages && { messages }),
          ...(add.length && { log: [...(boardChatRow(db, shotId)?.log ?? []), ...add] }),
          updatedAt: now(),
        })
        .where(eq(storyboardChats.shotId, shotId))
        .run();

    const messages = withUserMessage(r.messages as MessageParam[], text, attachments);
    const shown = attachments.map((a) => ({ ...a, url: `/api/files/${a.sha256}` }));
    save(messages, { you: true, text, ...(shown.length && { attachments: shown }) });

    const sys = systemPrompt(db, 'storyboard', { projectId: shot.project_id, shotId });
    await toolChat(
      {
        ...{ db, llm: deps.llm, settings: getLlmSettings(db) },
        ...{ purpose: 'storyboard', promptVersion: sys.version },
        ...{ projectId: shot.project_id, shotId, buildId: r.id },
      },
      {
        system: [sys.text, guideBrief(db, shot)].filter(Boolean).join('\n\n'),
        ...{ tools: TOOLS, messages, maxSteps: MAX_STEPS },
        save: (m, reply) => save(m, ...(reply ? [{ you: false, text: reply }] : [])),
        run: (tool, input) =>
          runTool(deps, shot, text, tool, input, (e) => save(null, { you: false, text: '', ...e })),
      },
    );
  } finally {
    busy.delete(shotId);
  }
  return boardChat(db, shotId);
}

/** Runs one tool call and says what came of it, for the model. */
async function runTool(
  deps: Deps,
  shot: Shot,
  asked: string,
  tool: string,
  input: unknown,
  show: (e: Pick<Entry, 'board' | 'panel'>) => void,
): Promise<string> {
  const { db } = deps;
  if (tool === 'plan_panels') {
    const b = planStoryboard(db, shot, PlanPanels.parse(input).panels, asked);
    show({ board: b.id });
    return `Storyboard ${b.number} has ${b.panels.length} panels in words. The filmmaker sees them. None is drawn yet.`;
  }
  const newest = () => {
    const b = storyboardRows(db, shot.id)[0];
    if (!b) throw new Error('There is no storyboard yet. Call plan_panels first.');
    return b;
  };
  if (tool === 'reword_panel') {
    const { panel, ...to } = RewordPanel.parse(input);
    rewordPanel(db, newest().id, panel, to);
    return `Panel ${panel} has its new words. It is not drawn again until draw_panel.`;
  }
  if (tool === 'draw_panel') {
    const { panel, view } = DrawPanel.parse(input);
    const b = newest();
    const job_id = await drawOnePanel(db, b.id, panel, view);
    deps.kick();
    show({ panel: { board: b.id, n: panel, job_id } });
    return `Panel ${panel} is being drawn. The filmmaker sees it when it's done.`;
  }
  throw new Error(`There is no tool ${tool}.`);
}
