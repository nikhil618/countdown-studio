import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ChatHistory,
  ConversationList,
  Job,
  FILM_FPS,
  Preflight,
  ProjectDetail,
  ShotStoryboards,
  StoryboardChat,
  WorkflowDetail,
  type Shot,
} from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { blockouts, jobs, shots, storyboardChats, storyboards } from '../src/db/schema.js';
import { BlobStore } from '../src/lib/blobs.js';
import { panelRequest, sheetLayout } from '../src/llm/storyboard.js';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { frameAt, type BlockoutRow } from '../src/store/blockouts.js';
import { ensureBlob, importAsset } from '../src/store/library.js';
import { H3_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { fakeLlm, sse } from './fake-llm.js';
import { run } from './film-helpers.js';
import { makeApp } from './helpers.js';

const PANEL_FILE = 'storyboard-panel-h3-image.json';
const BUILTINS = path.resolve(import.meta.dirname, '../../../workflows/builtin');

describe('the merged size', () => {
  it('is 2048 along the short side, in multiples of 32, in a shape H3 takes', () => {
    const size = (...a: Parameters<typeof sheetLayout>) => {
      const s = sheetLayout(...a);
      return `${s.columns}x${s.rows} ${s.width}x${s.height}`;
    };
    expect(size('16:9', 4)).toBe('2x2 3648x2048');
    expect(size('16:9', 6)).toBe('2x3 2432x2048');
    for (const shape of ['16:9', '9:16', '1:1', '2.39:1'] as const)
      for (const n of [4, 6] as const) {
        const s = sheetLayout(shape, n);
        expect(s.columns * s.rows).toBe(n);
        expect(Math.min(s.width, s.height)).toBe(2048);
        expect([s.width % 32, s.height % 32]).toEqual([0, 0]);
        expect(s.width / s.height).toBeGreaterThanOrEqual(0.4);
        expect(s.width / s.height).toBeLessThanOrEqual(2.5);
      }
  });
});

describe('what a panel sends', () => {
  const ref = (name: string, kind: string, role = 'picture') => ({ name, kind, role });
  const shot = {
    refs: [
      ref('Grate', 'scene'),
      ref('Kai', 'character'),
      ref('Kai’s voice', 'voice', 'voice'),
      ref('Bag', 'prop'),
    ],
  } as unknown as Shot;
  const names = (view: string) => panelRequest(shot, view).refs.map((r) => r.name);

  it('is only the pictures its words name, counted from 1', () => {
    expect(names('Rain falls past <Subject 1>.')).toEqual(['Grate']);
    const { prompt, refs } = panelRequest(shot, 'The bag <Subject 3> hangs above <Subject 1>.');
    expect(refs.map((r) => r.name)).toEqual(['Grate', 'Bag']);
    expect(prompt).toContain('The prop Bag in <Picture 2> is <Subject 2>.');
    expect(prompt).toContain('The bag <Subject 2> hangs above <Subject 1>.');
    expect(prompt).not.toContain('Kai');
    expect(prompt).not.toContain('<Subject 3>');
  });

  it('is also an earlier panel, as the last picture', () => {
    const { prompt, refs } = panelRequest(shot, 'The bag <Subject 3> hangs.', { before: true });
    expect(refs.map((r) => r.name)).toEqual(['Bag']);
    expect(prompt).toContain('<Picture 2> is an earlier frame of the same continuous take.');
    expect(prompt).toContain('<Picture 2> is partially preserved');
  });

  it('is also a frame of the blockout, before the earlier panel', () => {
    const cast = [
      { name: 'Bag', color: 'blue' },
      { name: 'Kai', color: 'red' },
    ];
    const layout = { info: { cast } } as unknown as BlockoutRow;
    const { prompt } = panelRequest(shot, 'The bag <Subject 3> hangs.', { layout, before: true });
    expect(prompt).toContain('<Picture 2> is a plain 3D layout of the target image.');
    expect(prompt).toContain('In it, the blue shape is <Subject 1>.');
    expect(prompt).not.toContain('Kai');
    expect(prompt).toContain('<Picture 3> is an earlier frame');
  });

  it('takes the blockout frame at the panel’s moment', () => {
    const row = { leadS: 0, durationS: 8, frames: 192 } as BlockoutRow;
    const at = (moment: string) => frameAt(row, 8, moment, 0.5) / FILM_FPS;
    expect(at('0 s')).toBe(0);
    expect(at('2 to 4 s')).toBe(3);
    expect(at('The end of 8 s')).toBeCloseTo(191 / FILM_FPS);
    expect(at('Halfway')).toBe(4);
    // Made for a shot half as long, and opening on a second of the take before.
    const short = { leadS: 1, durationS: 4, frames: 150 } as BlockoutRow;
    expect(frameAt(short, 8, '4 s', 0)).toBe(3 * FILM_FPS);
  });

  it('is every picture when the words name none', () => {
    expect(names('Closer on the bag.')).toEqual(['Grate', 'Kai', 'Bag']);
  });
});

describe('storyboards of a shot', () => {
  /** Solid pictures, so each place in the merged one can be told apart. */
  const COLORS = ['red', 'lime', 'blue', 'yellow', 'white', 'magenta'];
  let pictures: Buffer[] = [];
  beforeAll(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'panels-'));
    pictures = await Promise.all(
      COLORS.map(async (c) => {
        const f = path.join(dir, `${c}.png`);
        const src = `color=c=${c}:s=272x154`;
        await run(ffmpegPath(), ['-v', 'error', '-f', 'lavfi', '-i', src, '-frames:v', '1', f]);
        return readFileSync(f);
      }),
    );
  });

  let app: FastifyInstance;
  let pod: FakeComfy | undefined;
  afterEach(async () => {
    await app?.close();
    await pod?.close();
    pod = undefined;
  });
  const inject = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object });
  const settle = async () => {
    for (let i = 0; i < 12; i++) {
      await app.dispatcher.tick();
      await app.dispatcher.idle();
    }
  };

  const PLAN = {
    ...{ shot: 'S1-C1', action_in: 'on the street', camera_in: 'on the street' },
    ...{ camera_sees: 'the wet street', place_name: 'Street' },
  };
  const panels = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ...{ moment: `${i} s`, caption: `Beat ${i + 1}` },
      view: `VIEW-${i + 1} of <Subject 1>.`,
    }));
  const draw = (panel: number, view?: string): [string, object] => [
    'draw_panel',
    { panel, ...(view && { view }) },
  ];
  const SECTIONS = {
    ...{ summary: '<Subject 1> stops.', retention: '<Subject 1>: fully_preserved.' },
    ...{ description: '[Shot 1] <Subject 1> stops.', soundscape: 'Rain.', music: 'N/A' },
  };

  /** One shot with Kai's picture; the model answers a message with the tools `steps` names. */
  async function studio(slots = 3) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
    await copyFile(path.join(BUILTINS, PANEL_FILE), path.join(dir, PANEL_FILE));
    const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
    const db = openDb(path.join(data, 'studio.db'));
    const blobs = new BlobStore(path.join(data, 'blobs'));
    let steps: [string, object][] = [];
    let failing = false;
    const llm = fakeLlm((p) => {
      if (failing) {
        failing = false;
        throw new Error('Down');
      }
      const text = (t: string) => ({ content: [{ type: 'text', text: t }] });
      if (p.output_config?.format) return text(JSON.stringify(SECTIONS));
      const s = steps.shift();
      return s
        ? { content: [{ type: 'tool_use', id: `t${steps.length}`, name: s[0], input: s[1] }] }
        : text('Done.');
    });
    app = await makeApp(
      { DATA_DIR: data, BUILTIN_WORKFLOWS_DIR: dir },
      { db, llm: () => llm.client },
    );
    const graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> =
      structuredClone(H3_GRAPH);
    const nodes = Array.from({ length: slots }, (_, i) => `${31 + i}`);
    nodes.forEach((id, i) => {
      graph[id] = { class_type: 'LoadImage', inputs: { image: 'x.png' } };
      graph['4']!.inputs[`ref_images.ref_image_${i}`] = [id, 0];
    });
    const h3 = WorkflowDetail.parse(
      (await inject('POST', '/workflows', { name: 'H3', purpose: 'shot_video', graph })).json(),
    );
    const pictureSlots = nodes.map((node_id) => ({ node_id, input: 'image' }));
    await inject('PUT', `/workflows/${h3.id}/mapping`, { ...h3.mapping, pictures: pictureSlots });
    await inject('PUT', '/workflow-defaults', { purpose: 'shot_video', workflow_id: h3.id });

    pod = await startFakeComfy();
    pod.pollsToFinish = 0;
    const panelGraph = JSON.parse(readFileSync(path.join(BUILTINS, PANEL_FILE), 'utf8')).graph;
    pod.classes = [...Object.values(panelGraph), ...Object.values(graph)].map(
      (n) => (n as { class_type: string }).class_type,
    );
    pod.extFor = (g) => (JSON.stringify(g).includes('VIEW-') ? 'png' : 'mp4');
    // The picture a panel gets is told by its words.
    pod.pngFor = (f) => {
      const id = /studio_(p\d+)/.exec(f)![1];
      const words = JSON.stringify(pod!.prompts.find((p) => p.id === id)!.graph);
      return pictures[Number(/VIEW-(\d)/.exec(words)![1]) - 1]!;
    };
    await inject('POST', '/pods', { name: 'Pod', url: pod.url, auth: 'none' });

    const { project } = (await inject('POST', '/projects', { name: 'Film' })).json();
    const file = { mime: 'image/png', filename: 'kai.png' };
    const put = await blobs.put(Readable.from([Buffer.from('kai')]));
    ensureBlob(db, { ...file, sha256: put.sha256, bytes: put.bytes });
    const { asset } = importAsset(db, {
      ...{ kind: 'character', name: 'Kai', notes: '', projectId: project.id },
      file: { ...file, sha256: put.sha256, bytes: put.bytes },
    });
    await inject('POST', `/projects/${project.id}/shots`, {
      request_id: 'r',
      shots: ['Drain', 'Claw'].map((title) => ({
        ...{ title, description: `${title} happens.`, duration_s: 4 },
      })),
    });
    const list = async () =>
      ProjectDetail.parse((await inject('GET', `/projects/${project.id}`)).json()).shots;
    const [first] = await list();
    const saved = await inject('PUT', `/shots/${first!.id}/materials`, {
      expected_revision: first!.revision,
      refs: [{ asset_id: asset.id, role: 'picture' }],
    });
    expect(saved.statusCode).toBe(200);
    const tell = async (next: [string, object][], shot: Shot = first!) => {
      steps = next;
      const at = `/projects/${project.id}/chat`;
      const r = await inject('POST', `${at}/stream`, {
        ...{ text: 'Go', shot_id: shot.id, chat: 'shot' },
      });
      return sse(r.body);
    };
    const boards = async () =>
      ShotStoryboards.parse((await inject('GET', `/shots/${first!.id}/storyboards`)).json());
    const at = `/shots/${first!.id}/storyboard-chat`;
    /** A message in the storyboard's chat, answered with the tools `next` names. */
    const say = async (next: [string, object][], text = 'Go on') => {
      steps = next;
      const r = await inject('POST', at, { text });
      expect(r.statusCode, r.body).toBe(200);
      return StoryboardChat.parse(r.json());
    };
    /** Plans a storyboard and draws every panel of it. */
    const make = (n = 4) =>
      say([['plan_panels', { panels: panels(n) }], ...panels(n).map((_, i) => draw(i + 1))]);
    const history = async () =>
      ChatHistory.parse(
        (await inject('GET', `/projects/${project.id}/chat/history?shot_id=${first!.id}`)).json(),
      );
    return {
      db,
      blobs,
      llm,
      project,
      shot: first!,
      list,
      tell,
      say,
      make,
      boards,
      history,
      fail: () => (failing = true),
    };
  }
  const ok = (r: { statusCode: number; json: () => unknown; body: string }) => {
    expect(r.statusCode, r.body).toBe(200);
    return ShotStoryboards.parse(r.json());
  };
  /** The color in the middle of each place of a merged picture. */
  async function places(file: string, columns: number, rows: number) {
    const args = ['-v', 'error', '-i', file, '-vf', `scale=${columns}:${rows}:flags=area`];
    const { stdout } = await run(
      ffmpegPath(),
      [...args, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { encoding: 'buffer' },
    );
    return Array.from({ length: columns * rows }, (_, i) =>
      [...stdout.subarray(i * 3, i * 3 + 3)].map((v) => (v > 128 ? 1 : 0)).join(''),
    );
  }

  it('draws panels one by one, retakes and picks, merges, and follows it into the render', async () => {
    const s = await studio();
    // Before the first message there is a page, but nothing in the Library.
    const chatAt = `/shots/${s.shot.id}/storyboard-chat`;
    expect((await inject('GET', chatAt)).json()).toMatchObject({
      id: null,
      log: [],
      blocked: null,
    });
    expect((await inject('GET', '/storyboards')).json()).toEqual([]);

    // The plan, and only the first panel on a pod.
    let chat = await s.say([['plan_panels', { panels: panels(4) }], draw(1)], 'Plan it');
    let [b] = (await s.boards()).versions;
    expect(b!.panels.map((p) => p.caption)).toEqual(['Beat 1', 'Beat 2', 'Beat 3', 'Beat 4']);
    expect(b!.panels.map((p) => p.takes.length)).toEqual([1, 0, 0, 0]);
    expect(chat.log).toEqual([
      { you: true, text: 'Plan it' },
      { you: false, text: '', board: b!.id },
      {
        ...{ you: false, text: '' },
        panel: { board: b!.id, n: 1, job_id: b!.panels[0]!.takes[0]!.job_id },
      },
      { you: false, text: 'Done.' },
    ]);
    await settle();
    expect(pod!.prompts).toHaveLength(1);
    const early = await inject('POST', `/storyboards/${b!.id}/merge`, {});
    expect(early.json().detail.message).toContain('Panels 2, 3, 4 have no finished picture');

    // Words can change before a panel is drawn, and the next message sees where it all stands.
    chat = await s.say([
      ['reword_panel', { panel: 4, caption: 'The end' }],
      ['reword_panel', { panel: 4, caption: 'Beat 4' }],
      draw(7),
      draw(2),
    ]);
    expect(chat.log.filter((m) => m.panel)).toHaveLength(2);
    expect(String(s.llm.requests.at(-1)!.system)).toContain('Panel 1 (0 s), drawn. Beat 1');
    expect(String(s.llm.requests.at(-1)!.system)).toContain('Panel 2 (1 s), not drawn yet');
    expect(JSON.stringify(s.llm.requests.at(-1)!.messages)).toContain('expected number to be <=6');
    // A panel can also be drawn with the button under it.
    await s.say([draw(3)]);
    ok(await inject('POST', `/storyboards/${b!.id}/panels/4/retake`, {}));

    await settle();
    // Four pictures, each with its own words, Kai's reference and the 4 MP size.
    expect(pod!.prompts).toHaveLength(4);
    pod!.prompts.forEach((p, i) => {
      const words = JSON.stringify(p.graph);
      expect(words).toContain(`VIEW-${i + 1}`);
      expect(words).toContain('The character Kai in <Picture 1> is <Subject 1>.');
      expect(words).toContain('<Subject 1> is partially preserved');
      expect(words.match(/VIEW-/g)).toHaveLength(1);
      expect(p.graph['5']!.inputs).toMatchObject({ width: 2720, height: 1536 });
    });
    [b] = (await s.boards()).versions;
    const firstTake = b!.panels[1]!.picked!;
    expect(firstTake).toBeTruthy();

    // A retake with new words leaves the others alone; the earlier take can be chosen again.
    const others = [0, 2, 3].map((i) => b!.panels[i]!.takes.length);
    await s.say([draw(2, 'VIEW-6 of <Subject 1>.')], 'Closer in panel 2');
    await settle();
    [b] = (await s.boards()).versions;
    expect(b!.panels[1]!.takes).toHaveLength(2);
    expect(b!.panels[1]!.view).toBe('VIEW-6 of <Subject 1>.');
    expect(b!.panels[1]!.picked).toBe(b!.panels[1]!.takes[1]!.job_id);
    expect([0, 2, 3].map((i) => b!.panels[i]!.takes.length)).toEqual(others);
    expect((await inject('POST', `/storyboards/${b!.id}/panels/5/retake`, {})).statusCode).toBe(
      400,
    );

    let all = ok(await inject('POST', `/storyboards/${b!.id}/merge`, {}));
    expect(all).toMatchObject({ in_use: b!.id, send: true, send_problem: null });
    const sheet = s.db.select().from(storyboards).get()!.sheet!.sha256;
    const file = s.blobs.pathOf(sheet);
    const probe = await run(ffmpegPath(), ['-i', file]).catch((e: { stderr: string }) => e);
    expect(probe.stderr).toContain('3648x2048');
    expect(await places(file, 2, 2)).toEqual(['100', '101', '001', '110']);

    // Going back to the first take asks for a new merge, and the new one has it.
    const pick = `/storyboards/${b!.id}/panels/2/pick`;
    all = ok(await inject('PUT', pick, { job_id: firstTake }));
    expect(all.versions[0]!.sheet_current).toBe(false);
    all = ok(await inject('POST', `/storyboards/${b!.id}/merge`, {}));
    expect(all.versions[0]!.sheet_current).toBe(true);
    const again = s.db.select().from(storyboards).get()!.sheet!.sha256;
    expect(await places(s.blobs.pathOf(again), 2, 2)).toEqual(['100', '010', '001', '110']);

    // The Library lists it once, under its shot and project.
    const shelf = (await inject('GET', '/storyboards')).json();
    expect(shelf).toHaveLength(1);
    expect(shelf[0]).toMatchObject({
      ...{ shot_code: 'S1-C1', shot_title: 'Drain', project_name: 'Film', versions: 1 },
      ...{ in_use: true, storyboard: { id: b!.id } },
    });

    // The prompt writer reads every panel and sees the merged picture.
    await s.tell([
      ['plan_shot', PLAN],
      ['write_prompt', { shot: 'S1-C1', keep_place: true }],
    ]);
    const asked = s.llm.requests.find((r) => JSON.stringify(r).includes('STORYBOARD. The film'))!;
    const words = JSON.stringify(asked);
    for (const w of ['Panel 1 (0 s), Beat 1', 'VIEW-6', 'Panel 4 (3 s), Beat 4', '"image"'])
      expect(words).toContain(w);
    const [suggested] = (await s.history()).turns.at(-1)!.proposals;
    await inject('POST', `/projects/${s.project.id}/chat/proposals/${suggested!.id}/accept`, {});

    // The render gets it as the picture after Kai's, with a line that says what it is.
    const job = Job.parse((await inject('POST', `/shots/${s.shot.id}/submit`, {})).json());
    await settle();
    const sent = pod!.prompts.at(-1)!.graph;
    expect(pod!.uploads).toContain(sent['32']!.inputs.image);
    expect(sent['32']!.inputs.image).not.toBe(sent['31']!.inputs.image);
    expect(sent['2']!.inputs.text).toContain('<Picture 2> is the storyboard of this shot');
    expect(sent['2']!.inputs.text).toContain('one continuous take');
    const inputs = () => s.db.select().from(jobs).all();
    expect(inputs().find((j) => j.id === job.id)!.inputs.pictures).toHaveLength(2);

    // Switched off, only Kai's picture goes, and the prompt says nothing of it.
    const off = { storyboard_id: b!.id, send: false };
    expect(ok(await inject('PUT', `/shots/${s.shot.id}/storyboard`, off)).send).toBe(false);
    await inject('POST', `/shots/${s.shot.id}/submit`, {});
    await settle();
    expect(pod!.prompts.at(-1)!.graph['2']!.inputs.text).not.toContain('storyboard');

    // Taken off, the shot has none; deleting the shot takes the panels with it.
    all = ok(await inject('PUT', `/shots/${s.shot.id}/storyboard`, { storyboard_id: null }));
    expect(all.in_use).toBeNull();
    const [now] = await s.list();
    const gone = await inject('DELETE', `/shots/${now!.id}`, { expected_revision: now!.revision });
    expect(gone.statusCode, gone.body).toBe(204);
    expect(s.db.select().from(storyboards).all()).toEqual([]);
    expect(inputs().filter((j) => j.kind === 'storyboard')).toEqual([]);
    expect(s.db.select().from(storyboardChats).all()).toEqual([]);
  });

  it('draws each panel from the one before it, waiting for it when it has to', async () => {
    const s = await studio();
    await s.make();
    const sent = () =>
      s.db
        .select()
        .from(jobs)
        .all()
        .map((j) => j.inputs.pictures.map((p) => p.filename));
    expect(sent()).toEqual([['Kai'], ['Kai'], ['Kai'], ['Kai']]);
    expect((await s.boards()).versions[0]!.panels[1]!.takes[0]!.waiting_for).toBe(
      'Waiting for panel 1, which it is drawn from.',
    );
    await settle();
    expect(sent()).toEqual([['Kai'], ['Kai', 'Panel 1'], ['Kai', 'Panel 2'], ['Kai', 'Panel 3']]);
    const [b] = (await s.boards()).versions;
    const made = b!.panels.map((p) => p.takes[0]!.url!.split('/').pop());
    expect(s.db.select().from(jobs).all()[2]!.inputs.pictures[1]!.sha256).toBe(made[1]);
    const words = pod!.prompts.map((p) => JSON.stringify(p.graph));
    expect(words[0]).not.toContain('an earlier frame');
    expect(words[1]).toContain('<Picture 2> is an earlier frame of the same continuous take.');
    expect(pod!.prompts[1]!.graph['22']).toBeDefined();

    // A chosen take is the one the next panel is drawn from.
    const retake = `/storyboards/${b!.id}/panels`;
    ok(await inject('POST', `${retake}/2/retake`, { view: 'VIEW-6 of <Subject 1>.' }));
    await settle();
    const first = b!.panels[1]!.takes[0]!.job_id;
    ok(await inject('PUT', `${retake}/2/pick`, { job_id: first }));
    ok(await inject('POST', `${retake}/3/retake`, {}));
    expect(s.db.select().from(jobs).all().at(-1)!.inputs.pictures[1]!.sha256).toBe(made[1]);
    await settle();

    // Canceled, the ones waiting for it end too, with the reason.
    ok(await inject('POST', `${retake}/1/retake`, {}));
    ok(await inject('POST', `${retake}/2/retake`, {}));
    const [one, two] = s.db.select().from(jobs).all().slice(-2);
    await inject('POST', `/jobs/${one!.id}/cancel`, {});
    const left = s.db
      .select()
      .from(jobs)
      .all()
      .find((j) => j.id === two!.id)!;
    expect(left.status).toBe('canceled');
    expect(left.error).toContain('Draw panel 1 first');
  });

  it('draws each panel over the frame of the blockout that guides the shot', async () => {
    const s = await studio();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'blockout-'));
    const clip = path.join(dir, 'b.mp4');
    const src = `testsrc=s=320x180:r=${FILM_FPS}:d=4`;
    await run(ffmpegPath(), ['-v', 'error', '-f', 'lavfi', '-i', src, clip]);
    const { sha256, bytes } = await s.blobs.put(Readable.from([readFileSync(clip)]));
    ensureBlob(s.db, { sha256, bytes, mime: 'video/mp4', filename: 'b.mp4' });
    s.db
      .insert(blockouts)
      .values({
        ...{ id: 'blk_1', shotId: s.shot.id, number: 1, request: '', status: 'ready' },
        ...{ durationS: 4, frames: 4 * FILM_FPS, frameShape: '16:9', colorSha: sha256 },
        info: {
          ...{ summary: '', camera: [], notes: [], brief: '' },
          cast: [{ name: 'Kai', color: 'red' }] as never,
        },
        createdAt: '2026-12-27T00:00:00.000Z',
      })
      .run();
    const guide = { blockout_id: 'blk_1', prompt: '' };
    s.db.update(shots).set({ guide }).run();
    await s.say([['plan_panels', { panels: panels(4) }], draw(1), draw(3)]);
    await settle();
    const sent = s.db.select().from(jobs).all();
    expect(sent.map((j) => j.inputs.pictures.map((p) => p.filename))).toEqual([
      ['Kai', 'Blockout 1, frame 0'],
      ['Kai', `Blockout 1, frame ${2 * FILM_FPS}`, 'Panel 1'],
    ]);
    expect(sent.map((j) => j.status)).toEqual(['succeeded', 'succeeded']);
    expect(sent[1]!.prompt).toContain('the red shape is <Subject 1>');
    expect(sent[1]!.prompt).toContain('<Picture 3> is an earlier frame');
  });

  it('takes 4 or 6 panels, and starts over without losing the storyboard before', async () => {
    const s = await studio();
    await s.say([['plan_panels', { panels: panels(5) }]]);
    expect(JSON.stringify(s.llm.requests.at(-1)!.messages)).toContain('Give exactly 4 or 6 panels');
    expect((await s.boards()).versions).toEqual([]);
    // Only talked about, it is in the Library already.
    expect((await inject('GET', '/storyboards')).json()).toMatchObject([{ storyboard: null }]);

    await s.say([['plan_panels', { panels: panels(4) }], draw(1)]);
    await s.say([['plan_panels', { panels: panels(6) }]]);
    const { versions } = await s.boards();
    expect(versions.map((v) => [v.number, v.panels.length])).toEqual([
      [2, 6],
      [1, 4],
    ]);
    // The panel still waiting for the old one isn't wanted any more.
    expect(s.db.select().from(jobs).get()!.status).toBe('canceled');
  });

  it('is a chat in Chats, and deleting it takes the storyboards with it', async () => {
    const s = await studio();
    await s.make();
    const key = `storyboard:${s.shot.id}`;
    const row = async () => {
      const r = await inject('GET', `/projects/${s.project.id}/conversations`);
      return ConversationList.parse(r.json()).conversations.find((c) => c.key === key);
    };
    expect(await row()).toMatchObject({ kind: 'storyboard', title: 'S1-C1 Drain', messages: 1 });
    await settle();
    expect(await row()).toMatchObject({ status: 'needs_you', done: 4 });
    expect((await inject('DELETE', `/conversations/${key}`)).statusCode).toBe(200);
    expect(await row()).toBeUndefined();
    expect((await s.boards()).versions).toEqual([]);
    expect((await inject('GET', '/storyboards')).json()).toEqual([]);
    expect(s.db.select().from(jobs).all()).toEqual([]);
  });

  it('deletes one storyboard, which the shot then stops following', async () => {
    const s = await studio();
    await s.make();
    await settle();
    const first = (await s.boards()).versions[0]!;
    ok(await inject('POST', `/storyboards/${first.id}/merge`, {}));
    await s.say([['plan_panels', { panels: panels(4) }], draw(1)]);
    const left = ok(await inject('DELETE', `/storyboards/${first.id}`));
    expect(left.versions.map((v) => v.number)).toEqual([2]);
    expect(left.in_use).toBeNull();
    expect(s.db.select().from(jobs).all()).toHaveLength(1);
    // One with a panel on a pod waits for it.
    s.db.update(jobs).set({ status: 'running' }).run();
    const busy = await inject('DELETE', `/storyboards/${left.versions[0]!.id}`);
    expect(busy.statusCode).toBe(409);
    expect((await s.boards()).versions).toHaveLength(1);
    s.db.update(jobs).set({ status: 'failed' }).run();
  });

  it('keeps the message when the model fails, and answers it with the next one', async () => {
    const s = await studio();
    s.fail();
    const at = `/shots/${s.shot.id}/storyboard-chat`;
    expect((await inject('POST', at, { text: 'First' })).statusCode).toBe(502);
    const chat = await s.say([], 'Second');
    expect(chat.running).toBe(false);
    expect(chat.log.map((m) => m.text)).toEqual(['First', 'Second', 'Done.']);
    expect(s.llm.requests.at(-1)!.messages).toHaveLength(1);
  });

  it('merges six wide panels two in a row', async () => {
    const s = await studio();
    await s.make(6);
    await settle();
    const [b] = (await s.boards()).versions;
    ok(await inject('POST', `/storyboards/${b!.id}/merge`, {}));
    const sheet = s.db.select().from(storyboards).get()!.sheet!.sha256;
    const at = await places(s.blobs.pathOf(sheet), 2, 3);
    expect(at).toEqual(['100', '010', '001', '110', '111', '101']);
  });

  it('says so when the workflow has no free place for it', async () => {
    const s = await studio(1);
    await s.make();
    await settle();
    const [b] = (await s.boards()).versions;
    const all = ok(await inject('POST', `/storyboards/${b!.id}/merge`, {}));
    expect(all.send_problem).toContain('isn’t sent to H3');
    const p = Preflight.parse((await inject('GET', `/shots/${s.shot.id}/preflight`)).json());
    expect(p.warnings.map((w) => w.code)).toContain('STORYBOARD_NOT_SENT');
  });

  it('refuses a shot without pictures, or one that carries on from the shot before', async () => {
    const s = await studio();
    const [, second] = await s.list();
    const at = `/shots/${second!.id}/storyboard-chat`;
    const ask = async () => {
      const r = await inject('POST', at, { text: 'Go' });
      expect(r.statusCode).toBe(400);
      expect((await inject('GET', at)).json().blocked).toBe(r.json().detail.message);
      return r.json().detail.message;
    };
    expect(await ask()).toContain('has no Picture refs yet');
    const joined = await inject('PUT', `/shots/${second!.id}/join`, { start: true });
    expect(joined.statusCode, joined.body).toBe(200);
    expect(await ask()).toContain('is made from the end of S1-C1');
    expect(s.db.select().from(storyboards).all()).toEqual([]);
  });
});
