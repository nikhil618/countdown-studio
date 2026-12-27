import { readFile } from 'node:fs/promises';
import type Anthropic from '@anthropic-ai/sdk';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { ImportKind, isSound, type ImportDraft, type ImportItem } from '@studio/shared';
import type { Db } from '../db/index.js';
import { blobs as blobTable } from '../db/schema.js';
import type { BlobStore } from '../lib/blobs.js';
import type { Previews } from '../lib/previews.js';
import { guard, structured } from '../llm/jobs.js';
import type { ClientFactory } from '../llm/settings.js';
import { getImport, saveImport } from '../store/imports.js';

/** Files sent to the model at once; press again for the rest. */
export const SORT_AT_ONCE = 24;
/** A picture with no small copy is only named, not shown, above this size. */
const MAX_SHOWN = 4 * 1024 * 1024;

const Sorted = z.object({
  files: z.array(
    z.object({
      file: z.number().int(),
      kind: ImportKind.nullable(),
      name: z.string(),
      view_of: z.number().int().nullable(),
      view: z.string(),
    }),
  ),
});

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;

/** Asks the model, once, what the files are that names and folders didn't settle. */
export const sortImport = (
  deps: { db: Db; llm: ClientFactory; blobs: BlobStore; previews: Previews },
  id: string,
): Promise<ImportDraft> =>
  guard(async () => {
    const { db } = deps;
    const draft = getImport(db, id);
    const todo = draft.items.filter((i) => !i.kind && !i.guess).slice(0, SORT_AT_ONCE);
    if (!todo.length) return draft;
    const rows = db
      .select()
      .from(blobTable)
      .where(
        inArray(
          blobTable.sha256,
          todo.map((i) => i.sha256),
        ),
      )
      .all();
    const names = [
      ...new Set(draft.shots.flatMap((s) => s.refs.map((r) => `${r.name} (${r.kind})`))),
    ];
    const have = draft.items.filter((i) => i.kind).map((i) => `${i.name} (${i.kind})`);
    const ask: Block[] = [
      {
        type: 'text',
        text: [
          `The story, from its start:\n${draft.story.slice(0, 6000) || '(none)'}`,
          `Names the shot list uses:\n${names.slice(0, 200).join(', ') || '(none)'}`,
          `Already sorted:\n${have.slice(0, 200).join(', ') || '(none)'}`,
          'The files to sort:',
        ].join('\n\n'),
      },
    ];
    for (const [n, item] of todo.entries()) {
      ask.push({ type: 'text', text: `File ${n + 1}: ${item.path}` });
      const b = rows.find((r) => r.sha256 === item.sha256);
      if (!b?.mime.startsWith('image/')) continue;
      const file = deps.blobs.pathOf(b.sha256);
      const small = await deps.previews.get({ ...b, file }, 480).catch(() => null);
      if (!small && b.bytes > MAX_SHOWN) continue;
      ask.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: (small?.mime ?? b.mime) as 'image/png',
          data: (await readFile(small?.file ?? file)).toString('base64'),
        },
      });
    }
    ask.push({ type: 'text', text: 'Sort every file now.' });
    const out = await structured(deps, { purpose: 'import_sort', ask, schema: Sorted });

    // The page may have changed the draft meanwhile: only files still unsorted are touched.
    const items = getImport(db, id).items.map((i) => ({ ...i }));
    const open = (n: number) => {
      const was = todo[n - 1];
      return was && items.find((i) => i.id === was.id && !i.kind);
    };
    const gone = new Set<ImportItem>();
    const answers = new Map(out.files.map((f) => [f.file, f]));
    const targets = new Map<number, ImportItem>();
    for (const n of todo.keys()) {
      const item = open(n + 1);
      if (item) targets.set(n + 1, item);
    }
    for (const [n, item] of targets) {
      item.guess = true;
      const a = answers.get(n);
      const sound = !rows.find((r) => r.sha256 === item.sha256)?.mime.startsWith('image/');
      if (!a?.kind || isSound(a.kind) !== sound) continue;
      item.kind = a.kind;
      if (a.name.trim()) item.name = a.name.trim().slice(0, 200);
    }
    for (const [n, item] of targets) {
      const a = answers.get(n);
      const main = a?.view_of && a.view_of !== n ? targets.get(a.view_of) : undefined;
      // Only onto a file that is itself a main one, so nothing goes round in circles.
      if (!main || !item.kind || isSound(item.kind) || main.kind !== item.kind) continue;
      if (answers.get(a!.view_of!)?.view_of) continue;
      main.views = [
        ...main.views,
        {
          path: item.path,
          sha256: item.sha256,
          name: a!.view.trim().slice(0, 200) || `View ${main.views.length + 2}`,
        },
        ...item.views,
      ].slice(0, 100);
      gone.add(item);
    }
    return saveImport(db, id, { items: items.filter((i) => !gone.has(i)) });
  });
