import { mkdtemp, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ImportContent,
  ImportDraft,
  ProjectDetail,
  SHOT_LIST_TEMPLATE,
  importBlockers,
  missingRefs,
  shotWarnings,
  type Asset,
  type Cleanup,
} from '@studio/shared';
import { readItems } from '../src/import/files.js';
import { decodeText, parseCsv, readShotCsv, readShotJson, secondsOf } from '../src/import/table.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp, multipart, png } from './helpers.js';

describe('shot lists', () => {
  it('reads quoted cells, other separators and Windows text', () => {
    expect(parseCsv('a;b\r\n"x; ""y""\nz";2\r\n;\r\n')).toEqual([
      ['a', 'b'],
      ['x; "y"\nz', '2'],
    ]);
    expect(decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toBe('café');
    expect(decodeText(Buffer.from('\ufeffcafé', 'utf16le'))).toContain('café');
  });

  it('reads lengths', () => {
    expect(['6', '6.5 s', '4,5', '0:06', '1:02', '1 min', 'soon'].map(secondsOf)).toEqual([
      6,
      6.5,
      4.5,
      6,
      62,
      60,
      null,
    ]);
  });

  it('reads the template', () => {
    const t = readShotCsv(SHOT_LIST_TEMPLATE)!.table;
    expect(t.shots).toHaveLength(2);
    expect(t.described).toEqual([]);
    expect(t.shots[1]).toMatchObject({ part: 'The alley', title: 'He stops', duration_s: 5 });
    expect(t.shots[1]!.refs.map((r) => `${r.kind}:${r.name}`)).toEqual([
      'character:Kai',
      'scene:Alley',
      'prop:Paper bag',
      'prop:Lamp',
      'voice:Kai',
    ]);
    expect(t.shots.flatMap(shotWarnings)).toEqual([]);
  });

  it('keeps every column, carries the scene down, and says what it settled', () => {
    const t = readShotCsv(
      'Scene,Shot,Status,Action,Camera,Prompt,Length\n1,1,ok,Kai runs. Rain falls.,Low angle,cinematic rain,6\n,2,,He stops,,,ages\n',
    )!.table;
    expect(t).toMatchObject({ described: ['Camera', 'Prompt'], ignored: ['Shot', 'Status'] });
    expect(t.shots[0]).toMatchObject({
      part: 'Scene 1',
      title: 'Kai runs',
      description: 'Kai runs. Rain falls.\nCamera: Low angle\nPrompt: cinematic rain',
    });
    expect(t.shots[1]).toMatchObject({ part: 'Scene 1', title: 'He stops', duration_s: 5 });
    expect(t.shots[1]!.note).toContain('ages');
    expect(readShotCsv('Name of beach,Price\nx,1\n')).toBeNull();
  });

  it('reads JSON scenes with shots', () => {
    const f = readShotJson(
      JSON.stringify({
        name: 'Night',
        aspect_ratio: '9:16',
        scenes: [
          {
            title: 'Alley',
            shots: [{ title: 'Run', duration_s: 7, characters: [{ name: 'Kai' }] }],
          },
        ],
      }),
    )!;
    expect(f).toMatchObject({ name: 'Night', frame_shape: '9:16' });
    expect(f.table.shots[0]).toMatchObject({
      part: 'Alley',
      duration_s: 7,
      refs: [{ kind: 'character', name: 'Kai' }],
    });
  });
});

describe('files', () => {
  const items = (...paths: string[]) =>
    readItems(
      paths.map((p) => ({ path: p, sha256: 'a'.repeat(64) })),
      [],
    ).map((i) => [i.kind, i.name, ...i.views.map((v) => v.name)]);

  it('names things from folders and file names', () => {
    expect(
      items(
        'characters/Kai.png',
        'characters/Kai - side.png',
        'characters/June/front.png',
        'characters/June/june_face.png',
        'places/Street 1.png',
        'places/Street 2.png',
        'props/Lamp - broken.png',
        'voices/Kai.wav',
        'prop_paper bag.png',
        'costumes/Kai.png',
        'IMG_2041.png',
      ),
    ).toEqual([
      ['character', 'Kai', 'side'],
      ['character', 'June', 'face'],
      ['scene', 'Street 1'],
      ['scene', 'Street 2'],
      ['prop', 'Lamp - broken'],
      ['voice', 'Kai'],
      ['prop', 'paper bag'],
      ['costume', 'Kai costume'],
      [null, 'IMG 2041'],
    ]);
  });
});

describe('import', () => {
  let app: FastifyInstance;
  let answer: unknown;
  let dataDir: string;
  const { client, requests } = fakeLlm(() => ({
    content: [{ type: 'text', text: JSON.stringify(answer) }],
  }));
  beforeEach(async () => {
    requests.length = 0;
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'import-'));
    app = await makeApp({ DATA_DIR: dataDir }, { llm: () => client });
  });
  afterEach(() => app.close());

  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url: `/api${url}`, ...(payload && { payload }) });
  async function start(files: Record<string, Buffer | string>, folder = 'Night market') {
    const sent = [];
    for (const [name, data] of Object.entries(files)) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/imports/files',
        ...multipart(
          {},
          {
            name: name.split('/').pop()!,
            type: 'application/octet-stream',
            data: Buffer.from(data as string),
          },
        ),
      });
      expect(r.statusCode).toBe(201);
      sent.push({ path: name, sha256: (r.json() as { sha256: string }).sha256 });
    }
    const r = await call('POST', '/imports', { folder, files: sent });
    expect(r.statusCode, r.body).toBe(201);
    return ImportDraft.parse(r.json());
  }
  const library = async () => (await call('GET', '/library')).json() as Asset[];
  const projects = async () => (await call('GET', '/projects')).json() as unknown[];

  const rows = Array.from(
    { length: 40 },
    (_, n) =>
      `Scene ${Math.floor(n / 10) + 1},Beat ${n + 1},Kai walks,${4 + (n % 12)},Kai;June,Alley,Kai`,
  );
  const FOLDER = {
    'script.md': 'Kai walks home.\r\nIt rains.',
    'notes.txt': 'Call the studio',
    'look.txt': 'Cold blue light.',
    'shots.csv': ['Scene,Title,Description,Duration,Characters,Location,Voices', ...rows].join(
      '\n',
    ),
    'characters/Kai.png': png(1),
    'characters/Kai - side.png': png(2),
    'places/Alley.png': png(3),
    'voices/Kai.wav': Buffer.from('RIFFvoice'),
  };

  it('makes a whole project, in order, and adds nothing twice', async () => {
    const d = await start(FOLDER);
    expect(d).toMatchObject({
      name: 'Night market',
      story: 'Kai walks home.\nIt rains.',
      story_path: 'script.md',
      direction: 'Cold blue light.',
      skipped: [],
    });
    expect(missingRefs(d)).toEqual([{ kind: 'character', name: 'June', shots: 40 }]);
    expect(await projects()).toEqual([]);
    expect(await library()).toEqual([]);

    const r = await call('POST', `/imports/${d.id}/create`);
    expect(r.statusCode, r.body).toBe(201);
    const p = ProjectDetail.parse(r.json());
    expect(p.project).toMatchObject({ name: 'Night market', direction: 'Cold blue light.' });
    expect(p.parts).toHaveLength(4);
    expect(p.shots.map((s) => [s.title, s.duration_s])).toEqual(
      rows.map((_, n) => [`Beat ${n + 1}`, 4 + (n % 12)]),
    );
    expect(p.shots[39]!.code).toBe('S4-C10');
    expect(p.shots[0]!.refs.map((x) => [x.kind, x.name, x.role])).toEqual([
      ['character', 'Kai', 'picture'],
      ['scene', 'Alley', 'picture'],
      ['voice', 'Kai', 'voice'],
    ]);
    expect(p.shots[0]!.description).toBe('Kai walks\nAlso in this shot: June.');
    const lib = await library();
    expect(lib).toHaveLength(3);
    const kai = lib.find((a) => a.kind === 'character')!;
    expect(kai.latest.views.map((v) => v.name)).toEqual(['side']);
    expect(kai.tags).toEqual(['import: night market']);
    expect((await call('GET', '/imports')).json()).toEqual([]);
    expect((await call('POST', `/imports/${d.id}/create`)).statusCode).toBe(404);

    const again = await start(FOLDER, 'Second go');
    await call('POST', `/imports/${again.id}/create`);
    expect(await projects()).toHaveLength(2);
    expect(await library()).toEqual(
      lib.map((a) => expect.objectContaining({ id: a.id, tags: a.tags, name: a.name })),
    );
  });

  it('leaves nothing behind when it fails halfway', async () => {
    const d = await start(FOLDER);
    const items = d.items.map((i) => (i.kind === 'voice' ? { ...i, use_asset_id: 'ast_gone' } : i));
    expect(
      (await call('PUT', `/imports/${d.id}`, ImportContent.parse({ ...d, items }))).statusCode,
    ).toBe(200);
    const r = await call('POST', `/imports/${d.id}/create`);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ detail: { code: 'ASSET_GONE' } });
    expect(await projects()).toEqual([]);
    expect(await library()).toEqual([]);
    expect((await call('GET', `/imports/${d.id}`)).statusCode).toBe(200);
  });

  it('uses a chosen library asset under the project’s name for it', async () => {
    const first = await start({ 'characters/The creature.png': png(1) });
    await call('POST', `/imports/${first.id}/create`);
    const [creature] = await library();
    const d = await start({
      'characters/Hunter.png': png(2),
      'shots.csv': 'Title,Characters\nIt waits,Hunter\n',
    });
    const items = d.items.map((i) => ({ ...i, use_asset_id: creature!.id }));
    await call('PUT', `/imports/${d.id}`, ImportContent.parse({ ...d, items }));
    const p = ProjectDetail.parse((await call('POST', `/imports/${d.id}/create`)).json());
    expect(p.assets).toMatchObject([{ asset_id: creature!.id, name: 'Hunter' }]);
    expect(p.shots[0]!.refs).toMatchObject([{ asset_id: creature!.id, name: 'Hunter' }]);
    expect(await library()).toMatchObject([{ name: 'The creature' }]);
  });

  it('refuses names used twice, files from elsewhere and files it can’t read', async () => {
    const d = await start({ 'characters/Kai.png': png(1), 'props/Lamp.png': png(2) });
    const twice = d.items.map((i) => ({ ...i, name: 'Kai' }));
    expect(importBlockers({ ...d, items: twice })).toEqual([
      'Two files are called Kai. Rename one, or leave it out.',
    ]);
    await call('PUT', `/imports/${d.id}`, ImportContent.parse({ ...d, items: twice }));
    expect((await call('POST', `/imports/${d.id}/create`)).statusCode).toBe(409);
    const odd = [{ ...d.items[0]!, sha256: 'f'.repeat(64) }];
    expect(
      (await call('PUT', `/imports/${d.id}`, ImportContent.parse({ ...d, items: odd }))).statusCode,
    ).toBe(400);
    const r = await app.inject({
      method: 'POST',
      url: '/api/imports/files',
      ...multipart({}, { name: 'a.exe', type: 'image/png', data: png() }),
    });
    expect(r.statusCode).toBe(415);
  });

  it('switches the story file and keeps the draft', async () => {
    const d = await start(FOLDER);
    const r = await call('PUT', `/imports/${d.id}/story`, { path: 'notes.txt' });
    expect(r.json()).toMatchObject({ story: 'Call the studio', story_path: 'notes.txt' });
    expect((await call('GET', '/imports')).json()).toMatchObject([{ shots: 40, items: 3 }]);
    expect((await call('DELETE', `/imports/${d.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/imports/${d.id}`)).statusCode).toBe(404);
  });

  it('asks the model only about what is left, in one request, and marks guesses', async () => {
    const d = await start({
      'characters/Kai.png': png(1),
      'IMG_1.png': png(2),
      'IMG_2x.png': png(3),
      'poster.png': png(4),
      'clip.wav': 'RIFFx',
      'shots.csv': 'Title,Characters\nRun,June\n',
    });
    expect(requests).toHaveLength(0);
    const todo = d.items.filter((i) => !i.kind).map((i) => i.path);
    const at = (p: string) => todo.indexOf(p) + 1;
    answer = {
      files: [
        { file: at('IMG_1.png'), kind: 'character', name: 'June', view_of: null, view: '' },
        {
          file: at('IMG_2x.png'),
          kind: 'character',
          name: 'June',
          view_of: at('IMG_1.png'),
          view: 'side',
        },
        { file: at('poster.png'), kind: null, name: 'Poster', view_of: null, view: '' },
        // A sound is never a picture kind, whatever the model says.
        { file: at('clip.wav'), kind: 'prop', name: 'Clip', view_of: null, view: '' },
      ],
    };
    const r = await call('POST', `/imports/${d.id}/sort`);
    expect(r.statusCode, r.body).toBe(200);
    const out = ImportDraft.parse(r.json());
    expect(requests).toHaveLength(1);
    const content = requests[0]!.messages[0]!.content as { type: string }[];
    expect(content.filter((b) => b.type === 'image')).toHaveLength(3);
    expect(out.items.find((i) => i.name === 'June')).toMatchObject({
      kind: 'character',
      guess: true,
      views: [{ path: 'IMG_2x.png', name: 'side' }],
    });
    expect(
      out.items
        .filter((i) => !i.kind)
        .map((i) => i.path)
        .sort(),
    ).toEqual(['clip.wav', 'poster.png']);
    expect(out.items.find((i) => i.name === 'Kai')!.guess).toBe(false);
    await call('POST', `/imports/${d.id}/sort`);
    expect(requests).toHaveLength(1);
  });

  it('keeps a draft’s files out of disk clean up until it is discarded', async () => {
    const d = await start({ 'characters/Kai.png': png(1), 'story.txt': 'Kai runs' });
    const old = new Date(Date.now() - 24 * 3_600_000);
    for (const f of [...d.items, ...d.texts]) {
      const file = path.join(dataDir, 'blobs', f.sha256.slice(0, 2), f.sha256);
      await utimes(file, old, old);
    }
    const leftovers = async () =>
      ((await call('GET', '/cleanup?older_than_days=0')).json() as Cleanup).leftovers.count;
    expect(await leftovers()).toBe(0);
    await call('DELETE', `/imports/${d.id}`);
    expect(await leftovers()).toBe(2);
  });
});
