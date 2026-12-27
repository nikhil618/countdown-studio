import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Asset,
  ChatHistory,
  Job,
  Preflight,
  ProjectDetail,
  ShotStoryboards,
  WorkflowDetail,
  type Shot,
} from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { assets, jobs, storyboards } from '../src/db/schema.js';
import { BlobStore } from '../src/lib/blobs.js';
import { sheetLayout } from '../src/llm/storyboard.js';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { ensureBlob, importAsset } from '../src/store/library.js';
import { shelveMerged } from '../src/store/storyboards.js';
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
  const SECTIONS = {
    ...{ summary: '<Subject 1> stops.', retention: '<Subject 1>: fully_preserved.' },
    ...{ description: '[Shot 1] <Subject 1> stops.', soundscape: 'Rain.', music: 'N/A' },
  };

  /** One shot with Kai's picture; the model answers a message with the tools `steps` names. */
  async function studio(planned = 4, slots = 3) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
    await copyFile(path.join(BUILTINS, PANEL_FILE), path.join(dir, PANEL_FILE));
    const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
    const db = openDb(path.join(data, 'studio.db'));
    const blobs = new BlobStore(path.join(data, 'blobs'));
    let steps: [string, object][] = [];
    const llm = fakeLlm((p) => {
      const text = (t: string) => ({ content: [{ type: 'text', text: t }] });
      if (String(p.system).startsWith('You plan the storyboard'))
        return text(
          JSON.stringify({
            panels: Array.from({ length: planned }, (_, i) => ({
              ...{ moment: `${i} s`, caption: `Beat ${i + 1}` },
              view: `VIEW-${i + 1} of <Subject 1>.`,
            })),
          }),
        );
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
    /** Plans the shot, then makes its storyboard. */
    const make = () =>
      tell([
        ['plan_shot', PLAN],
        ['make_storyboard', { shot: 'S1-C1', keep_place: true }],
      ]);
    const history = async () =>
      ChatHistory.parse(
        (await inject('GET', `/projects/${project.id}/chat/history?shot_id=${first!.id}`)).json(),
      );
    return { db, blobs, llm, project, shot: first!, list, tell, make, boards, history };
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
    await s.make();
    let [b] = (await s.boards()).versions;
    expect(b!.panels.map((p) => p.caption)).toEqual(['Beat 1', 'Beat 2', 'Beat 3', 'Beat 4']);
    expect((await s.history()).turns[0]!.steps.map((x) => x.storyboard_id)).toContain(b!.id);
    const early = await inject('POST', `/storyboards/${b!.id}/merge`, {});
    expect(early.json().detail.message).toContain('Panels 1, 2, 3, 4 have no finished picture');

    await settle();
    // Four pictures, each with its own words, Kai's reference and the 4 MP size.
    expect(pod!.prompts).toHaveLength(4);
    pod!.prompts.forEach((p, i) => {
      const words = JSON.stringify(p.graph);
      expect(words).toContain(`VIEW-${i + 1}`);
      expect(words).toContain('<Subject 1> is');
      expect(words.match(/VIEW-/g)).toHaveLength(1);
      expect(p.graph['5']!.inputs).toMatchObject({ width: 2720, height: 1536 });
    });
    [b] = (await s.boards()).versions;
    const firstTake = b!.panels[1]!.picked!;
    expect(firstTake).toBeTruthy();

    // A retake with new words leaves the others alone; the earlier take can be chosen again.
    const others = [0, 2, 3].map((i) => b!.panels[i]!.takes.length);
    const retake = `/storyboards/${b!.id}/panels/2/retake`;
    ok(await inject('POST', retake, { view: 'VIEW-6 of <Subject 1>.' }));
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

    // It is one library item, with a version per merge and the panels as views.
    const items = async () =>
      (await inject('GET', '/library')).json().filter((a: Asset) => a.kind === 'storyboard');
    const [item] = (await items()) as Asset[];
    expect(await items()).toHaveLength(1);
    expect(item).toMatchObject({ name: 'Drain, storyboard 1', current_version: 2 });
    expect(item!.latest.views.map((v) => v.name)).toEqual([1, 2, 3, 4].map((n) => `Panel ${n}`));
    expect(item!.used_by.map((u) => u.shot_code)).toEqual(['S1-C1']);
    expect(item!.projects.map((p) => p.project_id)).toEqual([s.project.id]);
    const own = `/library/storyboard/${item!.id}`;
    expect((await inject('DELETE', own)).statusCode).toBe(409);
    // It isn't something the Director or a shot can pick as a ref.
    const film = ProjectDetail.parse((await inject('GET', `/projects/${s.project.id}`)).json());
    expect(film.assets.map((a) => a.name)).toEqual(['Kai']);
    const asRef = await inject('PUT', `/shots/${s.shot.id}/materials`, {
      expected_revision: film.shots[0]!.revision,
      refs: [{ asset_id: item!.id, role: 'picture' }],
    });
    expect(asRef.json().detail.code).toBe('NOT_A_SHOT_REF');
    const shelf = (await inject('GET', '/storyboards')).json();
    expect(shelf).toHaveLength(1);
    expect(shelf[0]).toMatchObject({
      ...{ shot_code: 'S1-C1', shot_title: 'Drain', project_name: 'Film' },
      ...{ in_use: true, asset_id: item!.id, storyboard: { id: b!.id } },
    });

    // The prompt writer reads every panel and sees the merged picture.
    await s.tell([['write_prompt', { shot: 'S1-C1', keep_place: true }]]);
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
  }, 30_000);

  it('keeps the last frame when five panels come back', async () => {
    const s = await studio(5);
    await s.make();
    const [b] = (await s.boards()).versions;
    expect(b!.panels.map((p) => p.caption)).toEqual(['Beat 1', 'Beat 2', 'Beat 3', 'Beat 5']);
  });

  it('merges six wide panels two in a row', async () => {
    const s = await studio(6);
    await s.make();
    await settle();
    const [b] = (await s.boards()).versions;
    ok(await inject('POST', `/storyboards/${b!.id}/merge`, {}));
    const sheet = s.db.select().from(storyboards).get()!.sheet!.sha256;
    const at = await places(s.blobs.pathOf(sheet), 2, 3);
    expect(at).toEqual(['100', '010', '001', '110', '111', '101']);
  });

  it('saves one merged before the library kept them, and removes it with its panels', async () => {
    const s = await studio();
    await s.make();
    await settle();
    const [b] = (await s.boards()).versions;
    expect((await inject('GET', '/storyboards')).json()[0].asset_id).toBeNull();
    ok(await inject('POST', `/storyboards/${b!.id}/merge`, {}));
    const kept = async () =>
      (await inject('GET', '/library')).json().filter((a: Asset) => a.kind === 'storyboard');
    // As the first release left it.
    s.db.update(storyboards).set({ assetId: null }).run();
    s.db.delete(assets).where(eq(assets.kind, 'storyboard')).run();
    shelveMerged(s.db);
    shelveMerged(s.db);
    const [item] = await kept();
    expect(await kept()).toHaveLength(1);
    expect((await inject('GET', '/storyboards')).json()[0].asset_id).toBe(item.id);

    await inject('PUT', `/shots/${s.shot.id}/storyboard`, { storyboard_id: null });
    expect((await inject('DELETE', `/library/storyboard/${item.id}`)).statusCode).toBe(204);
    expect(await kept()).toEqual([]);
    expect((await inject('GET', '/storyboards')).json()).toEqual([]);
  });

  it('says so when the workflow has no free place for it', async () => {
    const s = await studio(4, 1);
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
    const ask = async () => {
      await s.tell([['make_storyboard', { shot: 'S1-C2', keep_place: true }]], second);
      return JSON.stringify(s.llm.requests.at(-1)!.messages.at(-1));
    };
    expect(await ask()).toContain('has no Picture refs yet');
    const joined = await inject('PUT', `/shots/${second!.id}/join`, { start: true });
    expect(joined.statusCode, joined.body).toBe(200);
    expect(await ask()).toContain('is made from the end of S1-C1');
    expect(s.db.select().from(storyboards).all()).toEqual([]);
  });
});
