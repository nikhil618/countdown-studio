import {
  importFileType,
  isSound,
  type ImportFile,
  type ImportItem,
  type ImportKind,
  type ImportShot,
} from '@studio/shared';

const FOLDERS: Record<ImportKind, string[]> = {
  character: [
    'character',
    'characters',
    'char',
    'chars',
    'cast',
    'people',
    'creature',
    'creatures',
  ],
  costume: ['costume', 'costumes', 'wardrobe', 'outfits'],
  scene: [
    'place',
    'places',
    'location',
    'locations',
    'scene',
    'scenes',
    'set',
    'sets',
    'environment',
    'environments',
    'background',
    'backgrounds',
  ],
  prop: ['prop', 'props', 'object', 'objects', 'item', 'items'],
  voice: ['voice', 'voices', 'dialogue'],
  music: ['music', 'score', 'soundtrack', 'songs'],
};
/** Words at the end of a file name that say which side of a thing it shows. */
const VIEW =
  /^(front|back|side|left|right|rear|top|above|below|profile|face|head|bust|close ?up|close|wide|full|full ?body|body|sheet|full sheet|turnaround|three quarter|3 4|reverse|reverse angle|detail|interior|exterior|inside|outside|(left|right|front|back|rear) (side|view|profile)|view ?\d*|angle ?\d*|\d{1,2})$/i;

const kindOfFolder = (name: string) =>
  (Object.keys(FOLDERS) as ImportKind[]).find((k) =>
    FOLDERS[k].includes(name.trim().toLowerCase()),
  );
const tidy = (s: string) => s.replace(/[_\s]+/g, ' ').trim();
const plain = (s: string) => s.trim().toLowerCase();
const fits = (kind: ImportKind, audio: boolean) => isSound(kind) === audio;

type Read = {
  file: ImportFile;
  kind: ImportKind | null;
  name: string;
  view: string;
  audio: boolean;
};

/** "Kai - side" is a side view of Kai; "Paper bag" is just a name. */
function splitView(base: string): { name: string; view: string } {
  const text = tidy(base);
  const dash = /^(.+?)\s+[-–]\s+(.+)$/.exec(text);
  if (dash) return { name: dash[1]!, view: dash[2]! };
  const words = text.replace(/-/g, ' ').split(' ');
  // The longest ending that reads as a side.
  for (let n = 1; n < words.length; n++) {
    const end = words.slice(n).join(' ');
    if (VIEW.test(end)) return { name: words.slice(0, n).join(' '), view: end };
  }
  return { name: text, view: '' };
}

function readOne(file: ImportFile): Read {
  const audio = importFileType(file.path)!.type === 'audio';
  const parts = file.path.split('/');
  let base = parts.pop()!.replace(/\.[^.]+$/, '');
  let at = parts.length - 1;
  while (at >= 0 && !(kindOfFolder(parts[at]!) && fits(kindOfFolder(parts[at]!)!, audio))) at--;
  let kind = at >= 0 ? kindOfFolder(parts[at]!)! : null;
  // "prop_paper bag.png" says it in the file's own name.
  const prefix = /^([a-z]+)(?:_|\s*-\s*|\s*:\s*)(.+)$/i.exec(base);
  const said = prefix && kindOfFolder(prefix[1]!);
  if (said && fits(said, audio)) {
    kind ??= said;
    if (said === kind) base = prefix[2]!;
  }
  if (audio) return { file, kind, name: tidy(base), view: '', audio };
  // characters/Kai/side.png: the folder is who it is.
  const own = kind && at >= 0 ? parts[at + 1] : undefined;
  if (own) {
    const name = tidy(own);
    const rest = tidy(base);
    const after = plain(rest).startsWith(plain(name)) ? rest.slice(name.length) : rest;
    return { file, kind, name, view: after.replace(/^[-–\s]+/, ''), audio };
  }
  return { file, kind, ...splitView(base), audio };
}

/**
 * Pictures and sounds as things for the library, from their folders and names. Several pictures
 * of one thing become one item with views. What it can't place has no kind.
 */
export function readItems(files: ImportFile[], shots: ImportShot[]): ImportItem[] {
  const refs = shots.flatMap((s) => s.refs);
  const read = files.map(readOne);
  const groups = new Map<string, Read[]>();
  for (const r of read) {
    // A shot that names it says what it is.
    r.kind ??=
      refs.find((x) => plain(x.name) === plain(r.name) && fits(x.kind, r.audio))?.kind ?? null;
    const key = r.audio ? r.file.path : `${r.kind}:${plain(r.name)}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const sets = [...groups.values()].flatMap((all) => {
    // "Street 1" and "Street 2" are two streets, unless there is a plain "Street" they belong to.
    const numbered = all.some((r) => !r.view) ? [] : all.filter((r) => /^\d+$/.test(r.view));
    const own = numbered.map((r) => [{ ...r, name: `${r.name} ${r.view}`, view: '' }]);
    const g = all.filter((r) => !numbered.includes(r));
    if (!g.length) return own;
    // "Lamp - broken" with no other lamp is a name, not a view.
    if (g.length > 1 || !g[0]!.view) return [g, ...own];
    const r = g[0]!;
    return VIEW.test(r.view) || r.file.path.split('/').includes(r.name)
      ? [g, ...own]
      : [[{ ...r, name: `${r.name} - ${r.view}`, view: '' }], ...own];
  });
  const taken = new Set<string>();
  return sets.map((g, n) => {
    const main =
      g.find((r) => !r.view) ?? g.find((r) => /^(front|full|wide)/i.test(r.view)) ?? g[0]!;
    const free = (name: string) => {
      const key = `${main.kind && isSound(main.kind) ? main.kind : main.audio}:${plain(name)}`;
      return !taken.has(key) && !!taken.add(key);
    };
    let name = main.name.slice(0, 180) || 'Untitled';
    if (!free(name)) {
      const other = main.kind === 'costume' ? `${name} costume` : name;
      let k = 2;
      name = other;
      while (!free(name)) name = `${other} ${k++}`;
    }
    return {
      id: `i${n + 1}`,
      path: main.file.path,
      sha256: main.file.sha256,
      name,
      kind: main.kind,
      guess: false,
      use_asset_id: null,
      views: g
        .filter((r) => r !== main)
        .slice(0, 100)
        .map((r, i) => ({ ...r.file, name: (r.view || `View ${i + 2}`).slice(0, 200) })),
    };
  });
}
