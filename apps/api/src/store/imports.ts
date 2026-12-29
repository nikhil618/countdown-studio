import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  FrameShape,
  importBlockers,
  importFileType,
  isSound,
  itemFor,
  missingRefs,
  type ImportContent,
  type ImportDraft,
  type ImportSummary,
  type ProjectDetail,
  type StartImportBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assets,
  assetVersions,
  blobs as blobTable,
  imports,
  projectAssets,
  shotRefs,
} from '../db/schema.js';
import { decodeText, readShotCsv, readShotJson, type ShotFile } from '../import/table.js';
import { readItems } from '../import/files.js';
import type { BlobStore } from '../lib/blobs.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { bringVoices, importAsset } from './library.js';
import { createProject, getProject } from './projects.js';
import { createShots } from './shots.js';

type Saved = typeof imports.$inferSelect.draft;
const MAX_STORY = 1_000_000;

const nameOf = (path: string) => path.split('/').pop()!;
const baseOf = (path: string) => nameOf(path).replace(/\.[^.]+$/, '');

async function readText(blobs: BlobStore, sha256: string): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of blobs.read(sha256)) chunks.push(c as Buffer);
  return decodeText(Buffer.concat(chunks))
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

/** Reads a folder's uploaded files into a draft to review. Nothing is made yet. */
export async function startImport(
  db: Db,
  blobs: BlobStore,
  body: StartImportBody,
): Promise<ImportDraft> {
  const shas = [...new Set(body.files.map((f) => f.sha256))];
  const known = new Set<string>();
  for (let i = 0; i < shas.length; i += 500)
    for (const b of db
      .select({ sha: blobTable.sha256 })
      .from(blobTable)
      .where(inArray(blobTable.sha256, shas.slice(i, i + 500)))
      .all())
      known.add(b.sha);
  if (shas.some((s) => !known.has(s)))
    throw badRequest({ code: 'FILE_MISSING', message: 'Some files didn’t arrive. Try again.' });

  const skipped = [...body.skipped];
  const files = [...body.files].sort((a, b) =>
    a.path.localeCompare(b.path, 'en', { numeric: true }),
  );
  const ofType = (...types: string[]) =>
    files.filter((f) => types.includes(importFileType(f.path)?.type ?? ''));
  for (const f of files)
    if (!importFileType(f.path))
      skipped.push({ path: f.path, reason: 'The studio doesn’t read this type of file.' });

  // The shot list: a table that reads as one, first of all one named for it.
  let list: (ShotFile & { path: string }) | null = null;
  const likely = (path: string) => (/shot/i.test(nameOf(path)) ? 0 : 1);
  for (const f of ofType('table').sort((a, b) => likely(a.path) - likely(b.path))) {
    if (list) {
      skipped.push({ path: f.path, reason: `The shots came from ${nameOf(list.path)}.` });
      continue;
    }
    const text = await readText(blobs, f.sha256);
    const read = /\.json$/i.test(f.path) ? readShotJson(text) : readShotCsv(text);
    if (read && read.table.shots.length > 2000)
      skipped.push({ path: f.path, reason: 'It has over 2,000 shots.' });
    else if (read?.table.shots.length) list = { ...read, path: f.path };
    else
      skipped.push({
        path: f.path,
        reason: 'No shots found. A shot list needs headings, with one called Title or Description.',
      });
  }

  const texts: Saved['texts'] = [];
  const looks: string[] = [];
  for (const f of ofType('text')) {
    const text = await readText(blobs, f.sha256);
    if (!text.trim()) skipped.push({ path: f.path, reason: 'The file is empty.' });
    else if (/^(look|direction|style|tone)\b/i.test(baseOf(f.path)) && text.length <= 50_000)
      looks.push(text.trim());
    else if (text.length > MAX_STORY)
      skipped.push({ path: f.path, reason: 'It is over a million characters long.' });
    else texts.push(f);
  }
  const storyScore = (path: string) =>
    /\.fountain$/i.test(path)
      ? 3
      : /script|screenplay|story/i.test(baseOf(path))
        ? 2
        : /read ?me|notes?|licen[cs]e/i.test(baseOf(path))
          ? 0
          : 1;
  const storyFile = list?.story
    ? undefined
    : [...texts].sort((a, b) => storyScore(b.path) - storyScore(a.path))[0];
  const shape = FrameShape.safeParse(list?.frame_shape?.replace(/\s/g, ''));
  const shots = list?.table.shots ?? [];
  const draft: Saved = {
    folder: body.folder,
    name: (list?.name ?? body.folder).slice(0, 200),
    story:
      list?.story?.slice(0, MAX_STORY) ??
      (storyFile ? await readText(blobs, storyFile.sha256) : ''),
    direction: [list?.direction, ...looks].filter(Boolean).join('\n\n').slice(0, 100_000),
    frame_shape: shape.success ? shape.data : '16:9',
    items: readItems(ofType('picture', 'audio'), shots),
    shots,
    texts,
    story_path: storyFile?.path ?? null,
    shot_list: list && {
      path: list.path,
      described: list.table.described,
      ignored: list.table.ignored,
    },
    skipped,
  };
  const id = newId('imp');
  db.insert(imports).values({ id, draft, updatedAt: now() }).run();
  return getImport(db, id);
}

export function getImport(db: Db, id: string): ImportDraft {
  const r = db.select().from(imports).where(eq(imports.id, id)).get();
  if (!r) throw notFound('Import');
  return { ...r.draft, id: r.id, updated_at: r.updatedAt };
}

export const listImports = (db: Db): ImportSummary[] =>
  db
    .select()
    .from(imports)
    .orderBy(desc(imports.updatedAt))
    .all()
    .map(({ id, draft, updatedAt }) => ({
      id,
      name: draft.name || draft.folder || 'Untitled',
      shots: draft.shots.length,
      items: draft.items.filter((i) => i.kind).length,
      updated_at: updatedAt,
    }));

export function saveImport(db: Db, id: string, patch: Partial<Saved>): ImportDraft {
  const { id: _id, updated_at: _at, ...cur } = getImport(db, id);
  const next = { ...cur, ...patch };
  db.update(imports).set({ draft: next, updatedAt: now() }).where(eq(imports.id, id)).run();
  return getImport(db, id);
}

/** Saves the review page's changes. Files can move around in a draft, but not come from outside. */
export function editImport(db: Db, id: string, body: ImportContent): ImportDraft {
  const filesOf = (items: ImportContent['items']) =>
    items.flatMap((i) => [i, ...i.views]).map((f) => `${f.sha256} ${f.path}`);
  const have = new Set(filesOf(getImport(db, id).items));
  if (filesOf(body.items).some((f) => !have.has(f)))
    throw badRequest('A file in it isn’t part of this import');
  return saveImport(db, id, body);
}

/** Uses another of the folder's text files as the story. */
export async function setImportStory(db: Db, blobs: BlobStore, id: string, path: string) {
  const file = getImport(db, id).texts.find((t) => t.path === path);
  if (!file) throw notFound('Text file');
  const story = await readText(blobs, file.sha256);
  return saveImport(db, id, { story, story_path: path });
}

export function deleteImport(db: Db, id: string) {
  getImport(db, id);
  db.delete(imports).where(eq(imports.id, id)).run();
}

const plain = (s: string) => s.trim().toLowerCase();

/**
 * Makes the project from a draft, all of it or nothing. The library only gains assets: one that
 * is there already is used as it is.
 */
export function createFromImport(db: Db, id: string): ProjectDetail {
  const projectId = db.transaction((tx) => {
    const t = tx as unknown as Db;
    const draft = getImport(t, id);
    const blocked = importBlockers(draft);
    if (blocked.length) throw conflict({ code: 'IMPORT_NOT_READY', message: blocked.join(' ') });

    const { project } = createProject(t, {
      name: draft.name.trim(),
      story: draft.story,
      direction: draft.direction,
      frame_shape: draft.frame_shape,
      // A shot list that came along is already broken up its own way.
      pattern: draft.shots.length ? 'takes' : 'cuts',
      asset_ids: [],
    });

    const assetOf = new Map<string, string>();
    const pins = new Map<string, { version: number; library: string; names: string[] }>();
    for (const item of draft.items) {
      if (!item.kind) continue;
      const name = item.name.trim();
      let asset;
      if (item.use_asset_id) {
        asset = tx.select().from(assets).where(eq(assets.id, item.use_asset_id)).get();
        if (
          !asset ||
          isSound(item.kind) !== ['voice', 'music'].includes(asset.kind) ||
          (isSound(item.kind) && asset.kind !== item.kind)
        )
          throw conflict({
            code: 'ASSET_GONE',
            message: `The library asset chosen for ${name} can’t be used any more. Choose again.`,
          });
      } else {
        const blob = tx.select().from(blobTable).where(eq(blobTable.sha256, item.sha256)).get();
        if (!blob)
          throw conflict({
            code: 'FILE_MISSING',
            message: `The file for ${name} is gone. Import the folder again.`,
          });
        const made = importAsset(t, {
          kind: item.kind,
          name,
          notes: '',
          file: { ...blob, filename: nameOf(item.path).slice(0, 200) },
        });
        if (!made.deduplicated) {
          tx.update(assets)
            .set({ tags: [`import: ${plain(draft.name)}`.slice(0, 40).trim()] })
            .where(eq(assets.id, made.asset.id))
            .run();
          if (item.views.length)
            tx.update(assetVersions)
              .set({
                views: item.views.map((v, i) => ({
                  name: v.name.trim() || `View ${i + 2}`,
                  sha256: v.sha256,
                })),
              })
              .where(and(eq(assetVersions.assetId, made.asset.id), eq(assetVersions.version, 1)))
              .run();
        }
        asset = tx.select().from(assets).where(eq(assets.id, made.asset.id)).get()!;
      }
      assetOf.set(item.id, asset.id);
      const pin = pins.get(asset.id) ?? {
        version: asset.currentVersion,
        library: asset.name,
        names: [],
      };
      if (!pin.names.some((n) => plain(n) === plain(name))) pin.names.push(name);
      pins.set(asset.id, pin);
    }
    for (const [assetId, p] of pins)
      tx.insert(projectAssets)
        .values({
          projectId: project.id,
          assetId,
          version: p.version,
          // Empty when the project calls it what the library does.
          names: p.names.length === 1 && plain(p.names[0]!) === plain(p.library) ? [] : p.names,
        })
        .run();

    bringVoices(t, [...pins.keys()]);

    if (draft.shots.length) {
      const missing = missingRefs(draft);
      const { shots } = createShots(t, project.id, {
        request_id: `import:${id}`,
        one_take: false,
        shots: draft.shots.map((s) => {
          // A name with no file stays in the shot's words, so the Director knows it belongs there.
          const lost = s.refs.filter(
            (r) =>
              missing.some((m) => m.kind === r.kind && plain(m.name) === plain(r.name)) &&
              !plain(`${s.title}\n${s.description}`).includes(plain(r.name)),
          );
          const also = lost.length
            ? `Also in this shot: ${lost.map((r) => r.name).join(', ')}.`
            : '';
          return {
            part: s.part.trim(),
            title: s.title.trim(),
            description: [s.description.trim(), also].filter(Boolean).join('\n'),
            duration_s: s.duration_s,
          };
        }),
      });
      draft.shots.forEach((s, n) => {
        const ids = new Map<string, 'picture' | 'voice'>();
        for (const r of s.refs) {
          const item = itemFor(draft.items, r);
          if (item) ids.set(assetOf.get(item.id)!, r.kind === 'voice' ? 'voice' : 'picture');
        }
        if (ids.size)
          tx.insert(shotRefs)
            .values(
              [...ids].map(([assetId, role], position) => ({
                shotId: shots[n]!.id,
                position,
                assetId,
                role,
              })),
            )
            .run();
      });
    }
    tx.delete(imports).where(eq(imports.id, id)).run();
    return project.id;
  });
  return getProject(db, projectId);
}
