import { createHash } from 'node:crypto';
import type { PromptPurpose } from '@studio/shared';
import type { Db } from '../db/index.js';
import type { chatMessages } from '../db/schema.js';
import { buildVars, fill, resolvePrompt, usedVariables } from '../store/prompts.js';
import { getLlmSettings } from './settings.js';

/**
 * A Director chat keeps the instructions it started with, word for word, so the model provider
 * can reuse them (and the chat after them) at the cached price. What changes in the film while the
 * chat goes on is added to the end of the chat as a studio update, never by rewriting what was
 * already sent.
 */

type Row = Pick<typeof chatMessages.$inferSelect, 'role' | 'content' | 'archived'>;
type Vars = Record<string, string>;
type Held = { type: 'vars'; key?: string; vars: Vars };

/** Variables that change while the Director works, and what an update calls them. */
const LIVE: Record<string, string> = {
  'library.assets': 'Characters, places, props and voices in the project',
  'library.names': 'Characters, places, props and voices in the project',
  'shots.list': 'The storyboard',
  'shot.id': 'The code of the shot',
  'shot.title': 'The title of the shot',
  'shot.seconds': 'The length of the shot in seconds',
  'shot.style': 'The style of the shot',
  'shot.description': 'What happens in the shot',
  'shot.pictures': "The shot's Picture refs, in load order",
  'shot.voices': "The shot's voices",
  'shot.prompt': "The shot's H3 prompt",
  'shot.storyboard': "The shot's storyboard",
  'shot.before': 'The shot before',
  'shot.after': 'The shot after',
};

const ABOUT_UPDATES = `The story and film details above are from when this chat started. A message part that starts with "[Studio update]" comes from the studio, not the filmmaker, and says what has changed since. The newest update always wins over the details above and over earlier updates, even where the text above says it is always up to date.`;

/** How a line of a list starts: a shot's code, or an asset's name and kind. */
const LINE_KEY: Record<string, RegExp> = {
  'shots.list': /^- (\S+) /,
  'library.assets': /^- (.+? \(\w+)/,
  'library.names': /^- (.+? \(\w+)/,
};

/**
 * The lines of a list that changed or were added at its end. Null when that can't say it all: a
 * line went, moved or came in between, or a line can't be told from the others.
 */
export function changedLines(name: string, before: string, after: string): string[] | null {
  const re = LINE_KEY[name];
  if (!re) return null;
  const was = before.split('\n');
  const is = after.split('\n');
  const keys = (l: string[]) => l.map((x) => re.exec(x)?.[1]);
  const a = keys(was);
  const b = keys(is);
  if (b.includes(undefined) || new Set(b).size !== b.length) return null;
  if (a.some((k, i) => k !== b[i])) return null;
  return is.filter((l, i) => l !== was[i]);
}

function describeChanges(before: Vars, after: Vars): string {
  const parts = Object.keys(after)
    .filter((k) => after[k] !== before[k])
    .map((k) => {
      const now = after[k]!;
      const lines = changedLines(k, before[k] ?? '', now);
      return lines
        ? `${LIVE[k]}, only the lines that are new or changed:\n${lines.join('\n')}`
        : `${LIVE[k]}, now:\n${now || '(none)'}`;
    });
  return parts.length ? `[Studio update]\n${parts.join('\n\n')}` : '';
}

const heldIn = (r: Row) => (r.content as Held[]).find((b) => b.type === 'vars');

/** The rows the model still sees since its instructions were last written. */
const sinceStart = (rows: Row[]) => {
  const live = rows.filter((r) => !r.archived);
  const at = live.findLastIndex((r) => r.role === 'system');
  return at < 0 ? [] : live.slice(at);
};

/**
 * The instructions for the next call in a chat, and the row to save first, if any: the
 * instructions themselves when the chat starts (or its template, story or look changed), or an
 * update with what changed since the last one.
 */
export function standing(
  db: Db,
  purpose: PromptPurpose,
  ctx: { projectId: string; shotId?: string },
  rows: Row[],
): { version: number; text: string; add?: { role: 'system' | 'update'; content: unknown[] } } {
  const { version, text: template } = resolvePrompt(db, purpose, ctx.projectId);
  const all = buildVars(db, ctx);
  const used = usedVariables(template);
  const now: Vars = {};
  for (const k of used) if (k in LIVE) now[k] = all[k] ?? '';
  const fixed = used.filter((k) => !(k in LIVE)).map((k) => [k, all[k] ?? '']);
  // Switching storyboards on or off changes what the Director may offer, so it starts over too.
  fixed.push(['experimental', String(getLlmSettings(db).experimental)]);
  const key = createHash('sha256')
    .update(JSON.stringify([ABOUT_UPDATES, template, fixed]))
    .digest('hex');

  const [first, ...later] = sinceStart(rows);
  const start = first && heldIn(first);
  if (!first || !start || start.key !== key) {
    const text = `${fill(template, all).text}\n\n${ABOUT_UPDATES}`;
    return {
      version,
      text,
      add: {
        role: 'system',
        content: [
          { type: 'text', text },
          { type: 'vars', key, vars: now },
        ],
      },
    };
  }
  const text = (first.content as { text: string }[])[0]!.text;
  const known = later
    .filter((r) => r.role === 'update')
    .reduce<Vars>((v, r) => ({ ...v, ...heldIn(r)?.vars }), start.vars);
  const change = describeChanges(known, now);
  if (!change) return { version, text };
  return {
    version,
    text,
    add: {
      role: 'update',
      content: [
        { type: 'text', text: change },
        { type: 'vars', vars: now },
      ],
    },
  };
}
