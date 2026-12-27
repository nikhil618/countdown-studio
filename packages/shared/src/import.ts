import { z } from 'zod';
import { FrameShape, type Asset } from './models.js';

// ---------- Importing work made outside the studio ----------

/** What an imported file can become. */
export const ImportKind = z.enum(['character', 'costume', 'scene', 'prop', 'voice', 'music']);
export type ImportKind = z.infer<typeof ImportKind>;

/** Biggest file the studio takes. */
export const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
export const MAX_IMPORT_FILES = 1000;
/** References a shot can hold, and how many of each H3 reads. */
export const MAX_SHOT_REFS = 16;
export const H3_PICTURES = 9;
export const H3_VOICES = 3;
/** Shot lengths the studio renders, in seconds. */
export const SHOT_SECONDS = { min: 4, max: 15 };

/** Types by extension: browsers disagree on the type of audio, CSV and Markdown files. */
const TYPES = {
  picture: {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
  },
  audio: {
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
  },
  text: {
    txt: 'text/plain',
    md: 'text/markdown',
    markdown: 'text/markdown',
    fountain: 'text/plain',
  },
  table: { csv: 'text/csv', tsv: 'text/csv', json: 'application/json' },
} as const;
export type ImportFileType = keyof typeof TYPES;

const extOf = (path: string) => /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';

export function importFileType(path: string): { type: ImportFileType; mime: string } | null {
  const ext = extOf(path);
  for (const type of Object.keys(TYPES) as ImportFileType[]) {
    const mime = (TYPES[type] as Record<string, string>)[ext];
    if (mime) return { type, mime };
  }
  return null;
}

/** Files the computer keeps for itself, which nobody needs to hear about. */
export const isSystemFile = (path: string) =>
  path.split('/').some((p) => p.startsWith('.') || p === '__MACOSX') ||
  /(^|\/)(thumbs\.db|desktop\.ini)$/i.test(path);

/** Why a file can't be imported, or null when it can. */
export function importSkip(path: string, bytes: number): string | null {
  const ext = extOf(path);
  if (['pdf', 'doc', 'docx', 'fdx', 'rtf', 'odt'].includes(ext))
    return 'Save it as .txt, or paste its text into the story.';
  if (['xls', 'xlsx', 'ods', 'numbers'].includes(ext)) return 'Save the shot list as .csv.';
  if (['mp4', 'mov', 'webm', 'mkv', 'avi'].includes(ext)) return 'Clips can’t be imported yet.';
  if (!importFileType(path)) return 'The studio doesn’t read this type of file.';
  if (bytes === 0) return 'The file is empty.';
  if (bytes > MAX_IMPORT_BYTES) return 'It is over 200 MB.';
  return null;
}

const Path = z.string().min(1).max(1000);
const Sha = z.string().regex(/^[0-9a-f]{64}$/);

export const ImportFile = z.object({ path: Path, sha256: Sha });
export type ImportFile = z.infer<typeof ImportFile>;
export const ImportSkipped = z.object({ path: Path, reason: z.string().max(500) });
export type ImportSkipped = z.infer<typeof ImportSkipped>;

export const StartImportBody = z.object({
  folder: z.string().trim().max(200).default(''),
  files: z.array(ImportFile).min(1).max(MAX_IMPORT_FILES),
  skipped: z.array(ImportSkipped).max(5000).default([]),
});
export type StartImportBody = z.infer<typeof StartImportBody>;

/** A picture or sound that becomes a library asset. */
export const ImportItem = z.object({
  id: z.string().min(1).max(40),
  path: Path,
  sha256: Sha,
  name: z.string().max(200),
  /** null leaves it out. */
  kind: ImportKind.nullable(),
  /** The model sorted it, and nobody has checked. */
  guess: z.boolean().default(false),
  /** Extra pictures of the same thing. */
  views: z.array(z.object({ path: Path, sha256: Sha, name: z.string().max(200) })).max(100),
  /** Use this library asset instead of adding the file. */
  use_asset_id: z.string().nullable().default(null),
});
export type ImportItem = z.infer<typeof ImportItem>;

export const ImportRef = z.object({
  name: z.string().trim().min(1).max(200),
  kind: ImportKind,
});
export type ImportRef = z.infer<typeof ImportRef>;

export const ImportShot = z.object({
  id: z.string().min(1).max(40),
  part: z.string().max(200),
  title: z.string().max(300),
  description: z.string().max(20_000),
  duration_s: z.number().positive().max(120),
  refs: z.array(ImportRef).max(MAX_SHOT_REFS),
  /** Something about its row the reader had to settle. */
  note: z.string().max(1000).default(''),
});
export type ImportShot = z.infer<typeof ImportShot>;

/** The part of a draft the review page changes. */
export const ImportContent = z.object({
  name: z.string().max(200),
  story: z.string().max(1_000_000),
  direction: z.string().max(100_000),
  frame_shape: FrameShape,
  items: z.array(ImportItem).max(MAX_IMPORT_FILES),
  shots: z.array(ImportShot).max(2000),
});
export type ImportContent = z.infer<typeof ImportContent>;

export const ImportDraft = ImportContent.extend({
  id: z.string(),
  folder: z.string(),
  /** Text files that could be the story, and the one that is. */
  texts: z.array(z.object({ path: z.string(), sha256: z.string() })),
  story_path: z.string().nullable(),
  /** The file the shots came from, and what was done with its columns. */
  shot_list: z
    .object({
      path: z.string(),
      described: z.array(z.string()),
      ignored: z.array(z.string()),
    })
    .nullable(),
  skipped: z.array(ImportSkipped),
  updated_at: z.string(),
});
export type ImportDraft = z.infer<typeof ImportDraft>;

export const ImportSummary = z.object({
  id: z.string(),
  name: z.string(),
  shots: z.number().int(),
  items: z.number().int(),
  updated_at: z.string(),
});
export type ImportSummary = z.infer<typeof ImportSummary>;

export const ImportStoryBody = z.object({ path: Path });
export const ImportUploaded = z.object({ sha256: Sha, bytes: z.number().int() });

export const isSound = (kind: ImportKind) => kind === 'voice' || kind === 'music';
const plain = (s: string) => s.trim().toLowerCase();
/** A voice and a character can share a name; two characters can't, nor a character and a prop. */
const group = (kind: ImportKind) => (isSound(kind) ? kind : 'picture');

/** The imported thing a shot names. */
export const itemFor = (items: ImportItem[], ref: ImportRef) =>
  items.find(
    (i) => i.kind && group(i.kind) === group(ref.kind) && plain(i.name) === plain(ref.name),
  );

/** Names shots use that no file has, each once, with how many shots use it. */
export function missingRefs(c: Pick<ImportContent, 'items' | 'shots'>) {
  const out: (ImportRef & { shots: number })[] = [];
  for (const s of c.shots)
    for (const r of s.refs) {
      if (itemFor(c.items, r)) continue;
      const seen = out.find(
        (x) => group(x.kind) === group(r.kind) && plain(x.name) === plain(r.name),
      );
      if (seen) seen.shots += 1;
      else out.push({ ...r, shots: 1 });
    }
  return out;
}

/** What stops an import, in words. */
export function importBlockers(c: ImportContent): string[] {
  const out: string[] = [];
  if (!c.name.trim()) out.push('Give the project a name.');
  const kept = c.items.filter((i) => i.kind);
  if (kept.some((i) => !i.name.trim())) out.push('Give every picture and sound a name.');
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const i of kept) {
    if (!i.name.trim()) continue;
    const key = `${group(i.kind!)}:${plain(i.name)}`;
    if (seen.has(key)) twice.add(i.name.trim());
    seen.add(key);
  }
  for (const n of twice) out.push(`Two files are called ${n}. Rename one, or leave it out.`);
  const untitled = c.shots.filter((s) => !s.title.trim()).length;
  if (untitled) out.push(`${untitled === 1 ? 'A shot has' : `${untitled} shots have`} no title.`);
  return out;
}

/** What to look at on one shot before importing. None of it stops the import. */
export function shotWarnings(s: ImportShot): string[] {
  const out: string[] = [];
  if (s.note) out.push(s.note);
  if (s.duration_s < SHOT_SECONDS.min || s.duration_s > SHOT_SECONDS.max)
    out.push(
      `It is ${s.duration_s} s long. The studio renders ${SHOT_SECONDS.min} to ${SHOT_SECONDS.max} s.`,
    );
  const voices = s.refs.filter((r) => r.kind === 'voice').length;
  const pictures = s.refs.length - voices;
  if (pictures > H3_PICTURES)
    out.push(`It names ${pictures} pictures. H3 takes ${H3_PICTURES}, so take some out.`);
  if (voices > H3_VOICES)
    out.push(`It names ${voices} voices. H3 takes ${H3_VOICES}, so take some out.`);
  return out;
}

/** How a file compares with the library: the very same file, or another asset with its name. */
export function libraryMatch(
  item: ImportItem,
  library: Pick<Asset, 'id' | 'name' | 'kind' | 'latest'>[],
) {
  if (!item.kind) return null;
  const same = library.find((a) => a.kind === item.kind && a.latest.sha256 === item.sha256);
  if (same) return { same: true, asset: same };
  const named = library.find((a) => a.kind === item.kind && plain(a.name) === plain(item.name));
  return named ? { same: false, asset: named } : null;
}

/** A shot list to fill in. */
export const SHOT_LIST_TEMPLATE = [
  'Scene,Title,Description,Duration,Characters,Location,Props,Voices',
  '"The alley","Kai runs","Kai runs through the rain with the bag held tight.",6,"Kai","Alley","Paper bag",',
  '"The alley","He stops","Kai stops under a lamp and looks back. He says: ""Who is there?""",5,"Kai","Alley","Paper bag; Lamp","Kai"',
  '',
].join('\r\n');
