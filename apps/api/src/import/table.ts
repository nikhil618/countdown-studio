import { MAX_SHOT_REFS, type ImportKind, type ImportRef, type ImportShot } from '@studio/shared';

/** A text file's words, whichever way the computer that wrote it saved them. */
export function decodeText(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    // Excel on Windows saves plain CSV this way.
    return new TextDecoder('windows-1252').decode(data);
  }
}

/** Rows of a CSV file: quoted cells, and commas, semicolons or tabs between them. */
export function parseCsv(text: string): string[][] {
  const first = text.replace(/"[^"]*"/g, '').split(/\r?\n/, 1)[0]!;
  const count = (c: string) => first.split(c).length;
  const comma = [',', ';', '\t'].reduce((a, b) => (count(b) > count(a) ? b : a));
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"' && !cell.trim()) {
      cell = '';
      quoted = true;
    } else if (c === comma) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      rows.push([...row, cell]);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
}

type Role = 'part' | 'title' | 'description' | 'duration' | 'ignore' | ImportKind;
const COLUMNS: Record<Role, string[]> = {
  part: [
    'part',
    'scene',
    'sequence',
    'act',
    'scene name',
    'scene title',
    'scene number',
    'scene no',
  ],
  title: ['title', 'shot title', 'shot name', 'name', 'heading'],
  description: [
    'description',
    'shot description',
    'action',
    'what happens',
    'visual',
    'summary',
    'content',
  ],
  duration: [
    'duration',
    'length',
    'seconds',
    'secs',
    'time',
    'duration s',
    'duration sec',
    'duration seconds',
    'length s',
    'length seconds',
    'runtime',
  ],
  character: ['character', 'characters', 'cast', 'who', 'people', 'actors'],
  costume: ['costume', 'costumes', 'wardrobe'],
  scene: ['location', 'locations', 'place', 'places', 'setting', 'where', 'environment'],
  prop: ['prop', 'props', 'objects'],
  voice: ['voice', 'voices', 'speaker', 'speakers'],
  music: [],
  ignore: [
    'shot',
    'shot number',
    'shot no',
    'shot id',
    'number',
    'no',
    'id',
    'code',
    'position',
    'order',
    'status',
    'done',
    'take',
    'takes',
    'date',
  ],
};
const plainHeader = (h: string) =>
  h
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const roleOf = (h: string): Role | null =>
  (Object.keys(COLUMNS) as Role[]).find((r) => COLUMNS[r].includes(plainHeader(h))) ?? null;

/** Seconds from "6", "6.5 s", "0:06" or "1 min"; null when it can't tell. */
export function secondsOf(text: string): number | null {
  const t = text.trim().toLowerCase().replace(',', '.');
  if (/^\d+(:\d+){1,2}(\.\d+)?$/.test(t))
    return t.split(':').reduce((sum, x) => sum * 60 + Number(x), 0);
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?\.?$/.exec(t);
  return m ? Number(m[1]) * (m[2]?.startsWith('m') ? 60 : 1) : null;
}

export type ShotTable = { shots: ImportShot[]; described: string[]; ignored: string[] };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const firstWords = (s: string) => cut(s.split(/(?<=[.!?])\s|\n/)[0]!.replace(/[.\s]+$/, ''), 80);

/**
 * Shots from a table with headings. Columns it has no place for go into the description under
 * their own heading, so nothing in the list is lost. Null when it isn't a shot list.
 */
export function readShotTable(headers: string[], rows: string[][]): ShotTable | null {
  const roles = headers.map(roleOf);
  // "Shot" holds a number in some lists and the shot's name in others.
  const shotCol = headers.findIndex((h) => plainHeader(h) === 'shot');
  if (
    shotCol >= 0 &&
    !roles.includes('title') &&
    rows.some((r) => /\p{L}{3}/u.test(r[shotCol] ?? ''))
  )
    roles[shotCol] = 'title';
  if (!roles.includes('title') && !roles.includes('description')) return null;
  const used = (at: number) => rows.some((r) => r[at]);
  const extra = headers.flatMap((h, at) => (h && !roles[at] && used(at) ? [{ h, at }] : []));
  let part = '';
  const shots = rows.flatMap((cells, n): ImportShot[] => {
    const all = (role: Role) =>
      roles.flatMap((r, at) => (r === role && cells[at] ? [cells[at]] : []));
    const notes: string[] = [];
    // Lists often name the scene on its first row only.
    const named = all('part').join(', ');
    if (named) part = cut(/^\d+[a-z]?$/i.test(named) ? `Scene ${named}` : named, 200);
    const about = all('description').join('\n');
    const lines = extra.flatMap(({ h, at }) => (cells[at] ? [`${h}: ${cells[at]}`] : []));
    const title = all('title').join(', ') || firstWords(about);
    // A row with only a scene heading, or only a number.
    if (!title && !about && !lines.length) return [];
    let description = [about, ...lines].filter(Boolean).join('\n');
    if (description.length > 20_000) {
      description = cut(description, 20_000);
      notes.push('Its description was too long and is cut off.');
    }
    const time = all('duration')[0];
    let seconds = time ? secondsOf(time) : null;
    if (!time) notes.push('The list gives no length, so it is set to 5 s.');
    else if (!seconds || seconds > 120) {
      notes.push(`The list gives its length as “${cut(time, 40)}”, so it is set to 5 s.`);
      seconds = null;
    }
    const refs: ImportRef[] = [];
    for (const kind of ['character', 'costume', 'scene', 'prop', 'voice'] as const)
      for (const name of all(kind).flatMap((c) => c.split(/[,;|\n]/)))
        if (
          name.trim() &&
          !refs.some((r) => r.kind === kind && r.name.toLowerCase() === name.trim().toLowerCase())
        )
          refs.push({ kind, name: name.trim().slice(0, 200) });
    const over = refs.splice(MAX_SHOT_REFS);
    if (over.length)
      notes.push(cut(`Too many references. Left off: ${over.map((r) => r.name).join(', ')}.`, 500));
    return [
      {
        id: `s${n + 1}`,
        part,
        title: cut(title || `Shot ${n + 1}`, 300),
        description,
        duration_s: seconds ?? 5,
        refs,
        note: notes.join(' '),
      },
    ];
  });
  return {
    shots,
    described: extra.map((x) => x.h),
    ignored: headers.filter((h, at) => roles[at] === 'ignore' && used(at)),
  };
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const cellOf = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(cellOf).filter(Boolean).join('; ');
  if (isObject(v)) {
    if (typeof v.name === 'string') return v.name;
    return Object.entries(v)
      .map(([k, x]) => `${k}: ${cellOf(x)}`)
      .join('; ');
  }
  return String(v as string | number | boolean).trim();
};

export type ShotFile = {
  table: ShotTable;
  name?: string;
  story?: string;
  direction?: string;
  frame_shape?: string;
};

/** A shot list as JSON: a list of shots, or an object with `shots` or `scenes`. */
export function readShotJson(text: string): ShotFile | null {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const top = isObject(data) ? data : {};
  const project = isObject(top.project) ? { ...top.project, ...top } : top;
  const list: Json[] = [];
  const scenes = [top.scenes, top.parts].find(Array.isArray) as unknown[] | undefined;
  if (Array.isArray(data)) list.push(...data.filter(isObject));
  else if (Array.isArray(top.shots)) list.push(...top.shots.filter(isObject));
  else
    for (const s of (scenes ?? []).filter(isObject))
      for (const shot of (Array.isArray(s.shots) ? s.shots : []).filter(isObject))
        list.push({ scene: s.title ?? s.name ?? s.number ?? '', ...shot });
  if (!list.length) return null;
  const headers = [...new Set(list.flatMap((s) => Object.keys(s)))];
  const table = readShotTable(
    headers,
    list.map((s) => headers.map((h) => cellOf(s[h]))),
  );
  if (!table) return null;
  const word = (...keys: string[]) =>
    keys.map((k) => project[k]).find((v): v is string => typeof v === 'string' && !!v.trim());
  return {
    table,
    name: word('name', 'title', 'project'),
    story: word('story', 'script', 'synopsis'),
    direction: word('direction', 'look', 'style'),
    frame_shape: word('frame_shape', 'aspect_ratio', 'aspect'),
  };
}

export function readShotCsv(text: string): ShotFile | null {
  const [headers, ...rows] = parseCsv(text.replace(/^\uFEFF/, ''));
  const table = headers && rows.length ? readShotTable(headers, rows) : null;
  return table?.shots.length ? { table } : null;
}
