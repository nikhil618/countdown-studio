import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BlockoutPlay,
  Job,
  JobDetails,
  Preflight,
  ProjectDetail,
  ShotBlockouts,
  ShotRender,
  WorkflowDetail,
  type BlockoutScene,
  type Shot,
} from '@studio/shared';
import { len, Set3D, shares, stage, sub, tidy } from '@studio/blockout';
import { checkStage, smallFaces } from '../src/blockout/check.js';
import { cameraWords } from '../src/blockout/words.js';
import { retime } from '../src/blockout/write.js';
import { guideTag, wireGuide } from '../src/comfy/guide.js';
import type { ComfyGraph } from '../src/comfy/graph.js';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { pictureOf } from '../src/render/ffmpeg.js';
import { STREET } from './blockout-scene.js';
import { fakeLlm } from './fake-llm.js';
import { H3_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp, writePrompt } from './helpers.js';

/** The last frame of a clip as red, green and blue bytes. */
const lastFrame = (file: string) =>
  execFileSync(ffmpegPath(), [
    ...['-loglevel', 'error', '-sseof', '-0.1', '-i', file, '-frames:v', '1'],
    ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
  ]);

const SHAPE = { w: 1344, h: 768 };
const play = (s: BlockoutScene, seconds = 8) => stage(tidy(s, seconds).scene, seconds);
const change = (f: (s: BlockoutScene) => void) => {
  const s = structuredClone(STREET);
  f(s);
  return s;
};

describe('the scene', () => {
  it('moves the camera as written, evenly, with people on their feet', () => {
    const st = play(STREET);
    expect(st.moment(0).view.eye.map((x) => Math.round(x) + 0)).toEqual([0, 9, 5]);
    // Lands where the crane shot ends, and stays level with it through the arc.
    expect(st.moment(3).view.eye[1]).toBeCloseTo(1.6, 0);
    const kai = st.base('Kai', 5)!;
    expect(kai[2]).toBeCloseTo(-3.6, 1);
    // No frame jumps: each step is close to the one before.
    let last = 0;
    for (let f = 1; f < 192; f++) {
      const step = len(sub(st.moment(f / 24).view.eye, st.moment((f - 1) / 24).view.eye));
      expect(Math.abs(step - last)).toBeLessThan(0.04);
      last = step;
    }
    for (let t = 0; t < 8; t += 0.1) {
      const b = st.moment(t).bodies[0]!.body;
      expect(Math.min(b.ankles[0][1], b.ankles[1][1])).toBeLessThan(0.12);
      expect(len(sub(b.knees[0], b.hips[0]))).toBeCloseTo(0.45 * b.scale, 2);
    }
    // The bag stays in the hand it was given to.
    const m = st.moment(3);
    expect(len(sub(m.things[0]!.at.base, m.bodies[0]!.body.hands[0]))).toBeLessThan(0.2);
  });

  it('keeps a planted foot in place while walking', () => {
    const st = play(STREET);
    let slid = 0;
    let steps = 0;
    for (let f = 24; f < 72; f++) {
      const [a, b] = [st.moment(f / 24), st.moment((f + 1) / 24)].map((m) => m.bodies[0]!.body);
      for (const i of [0, 1] as const)
        if (a!.ankles[i][1] < 0.066 * 1.05 && b!.ankles[i][1] < 0.066 * 1.05) {
          slid += Math.abs(b!.ankles[i][2] - a!.ankles[i][2]);
          steps++;
        }
    }
    expect(steps).toBeGreaterThan(20);
    expect(slid / steps).toBeLessThan(0.01);
  });

  it('names the camera moves in H3’s words', () => {
    expect(cameraWords(play(STREET))).toEqual([
      '0-3 s: Pedestal Down with Push In, keeping Kai in frame, Zoom In',
      '3-6 s: Arc Shot 50 degrees to the right around Kai, Zoom In',
      expect.stringMatching(/^6-8 s: (Static Shot|Tilt Down)/),
    ]);
  });

  it('puts right small slips and names what it can’t', () => {
    const { scene, unknown } = tidy(
      change((s) => {
        s.camera.moves[1]!.from = 4;
        s.camera.moves[2]!.to = 99;
        s.camera.moves[2]!.aim.at = 'Nobody';
        s.people[0]!.marks.reverse();
        s.people[1]!.name = 'Kai';
        s.set[0]!.w = -6;
      }),
      8,
    );
    expect(scene.camera.moves.map((m) => [m.from, m.to])).toEqual([
      [0, 3],
      [3, 6],
      [6, 8],
    ]);
    expect(scene.people.map((p) => p.name)).toEqual(['Kai', 'Kai 2']);
    expect(scene.people[0]!.marks[0]!.t).toBe(0);
    expect(scene.set[0]!.w).toBe(6);
    expect(unknown).toEqual([expect.stringContaining('"Nobody"')]);
    const twice = retime(scene, 8, 4);
    expect(twice.camera.moves.at(-1)!.to).toBe(4);
  });

  it.each<[string, (s: BlockoutScene) => void, RegExp]>([
    ['the ground', () => {}, /Claw comes through solid ground/],
    [
      'a wall',
      (s) => Object.assign(s.camera, { x: -9, y: 5, z: -4 }),
      /camera is inside Left building/,
    ],
    ['a grate', (s) => (s.set[4]!.x = 0.75), /Claw passes through Grate/],
    ['speed', (s) => Object.assign(s.camera, { z: 60 }), /camera moves at \d+ m\/s/],
    ['a sprint', (s) => (s.people[0]!.marks[0]!.z = -60), /Kai moves faster/],
    [
      'a hidden subject',
      (s) =>
        s.set.push({ ...s.set[0]!, name: 'Fence', x: 0, z: -2.6, w: 9, h: 3, d: 0.1, turn: 0 }),
      /aimed at Kai, but something hides them/,
    ],
  ])('finds trouble with %s', (_, f, said) => {
    expect(checkStage(play(change(f)), SHAPE).join('\n')).toMatch(said);
  });

  it('wants something lopsided to circle', () => {
    const arc = (around: number, set: (s: BlockoutScene) => BlockoutScene['set']) =>
      checkStage(
        play(
          change((s) => {
            s.things = [];
            s.set = set(s);
            s.people = [{ ...s.people[0]!, marks: [{ ...s.people[0]!.marks[0]!, z: 0 }] }];
            Object.assign(s.camera.moves[1]!, { around });
          }),
        ),
        SHAPE,
      ).join('\n');
    const post = (s: BlockoutScene, x: number, z: number) => ({ ...s.set[5]!, x, z });
    const pair = (s: BlockoutScene) => [post(s, 6, 0), post(s, -6, 0)];
    const alike = /looks the same from both ends of the orbit at 3\.0 s/;
    expect(arc(180, pair)).toMatch(alike);
    expect(arc(-180, () => [])).toMatch(alike);
    // From a quarter of the way round, two posts line up differently.
    expect(arc(90, pair)).not.toMatch(alike);
    expect(arc(180, (s) => [...pair(s), post(s, 3, -6)])).not.toMatch(alike);
    // A long wall along one side is not the wall across the end.
    const wall = (s: BlockoutScene, x: number, z: number, turn: number) => ({
      ...{ ...s.set[0]!, x, z, turn },
      ...{ w: 12, h: 3, d: 0.2 },
    });
    const room = (s: BlockoutScene) => [wall(s, 0, -8, 0), wall(s, 0, 8, 0), wall(s, 8, 0, 0)];
    expect(arc(90, room)).not.toMatch(alike);
    expect(
      arc(90, (s) => [
        ...[wall(s, 0, -8, 0), wall(s, 0, 8, 0)],
        ...[wall(s, 8, 0, 90), wall(s, -8, 0, 90)],
      ]),
    ).toMatch(alike);
    expect(arc(30, pair)).not.toMatch(alike);
  });

  it('says whose face stays too small, not whose back is turned', () => {
    const size = { width: 1344, height: 768 };
    const faces = (z: number, facing: number, lens = 35) =>
      smallFaces(
        play(
          change((s) => {
            s.people = [{ ...s.people[0]!, marks: [{ ...s.people[0]!.marks[0]!, z: 0, facing }] }];
            Object.assign(s.camera, { x: 0, y: 1.5, z, lens, moves: [] });
          }),
        ),
        size,
      );
    // 0.19 m of head at 1.6 of 1.75 m tall, 1307 pixels of focal length, 6 m away: 38 pixels.
    expect(faces(6, 180)).toEqual([
      expect.stringMatching(/face of Kai is at most about 38 pixels/),
    ]);
    expect(faces(6, 180, 100)).toEqual([]);
    expect(faces(1.5, 180)).toEqual([]);
    expect(faces(6, 0)).toEqual([]);
  });

  it('counts only what the camera can see', () => {
    const plain = (fence: boolean) =>
      play(
        change((s) => {
          s.things = [];
          s.people = s.people.slice(0, 1);
          if (fence) s.set.push({ ...s.set[0]!, x: 0, z: -2.6, w: 9, h: 3, d: 0.1, turn: 0 });
        }),
      );
    const kai = (st: ReturnType<typeof play>) => shares(new Set3D(st, SHAPE), 6).get(1) ?? 0;
    expect(kai(plain(false))).toBeGreaterThan(0.03);
    expect(kai(plain(false))).toBeLessThan(0.5);
    expect(kai(plain(true))).toBe(0);
  });
});

describe('the guide in a workflow', () => {
  const graph = H3_GRAPH as unknown as ComfyGraph;
  it('goes into the first free video slot of the H3 node', () => {
    const g = wireGuide(graph, 'b.mp4');
    expect(g['4']!.inputs['ref_videos.ref_video_0']).toEqual(['studio_guide_frames', 0]);
    expect(g.studio_guide).toMatchObject({ class_type: 'LoadVideo', inputs: { file: 'b.mp4' } });
    expect(graph.studio_guide).toBeUndefined();
    const own = structuredClone(graph);
    own['4']!.inputs['ref_videos.ref_video_0'] = ['9', 0];
    expect(guideTag(own)).toBe(2);
    expect(wireGuide(own, 'b.mp4')['4']!.inputs['ref_videos.ref_video_1']).toBeDefined();
  });
  it('leaves other workflows alone', () => {
    const other = structuredClone(graph);
    other['4']!.class_type = 'MiniMaxH3ImageToVideo';
    expect(guideTag(other)).toBeUndefined();
    expect(wireGuide(other, 'b.mp4')).toBe(other);
    expect(wireGuide(graph, undefined)).toBe(graph);
  });
});

describe('blockouts of a shot', () => {
  let app: FastifyInstance;
  let pod: FakeComfy | undefined;
  afterEach(async () => {
    await app?.close();
    await pod?.close();
    pod = undefined;
  });
  const inject = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object });
  const CLEAN = change((s) => {
    s.things = s.things.slice(0, 2);
  });
  const text = (x: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(x) }] });

  async function studio(script: Parameters<typeof fakeLlm>[0], seconds = 4) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
    await writeFile(
      path.join(dir, 'h3.json'),
      JSON.stringify({ name: 'H3', purpose: 'shot_video', graph: H3_GRAPH }),
    );
    const llm = fakeLlm(script);
    app = await makeApp(
      { BUILTIN_WORKFLOWS_DIR: dir },
      { llm: () => llm.client, blockoutLong: 128 },
    );
    const fam = (await inject('GET', '/workflows')).json()[0];
    const own = WorkflowDetail.parse(
      (await inject('POST', `/workflows/${fam.latest.id}/duplicate`, {})).json(),
    );
    await inject('PUT', `/workflows/${own.id}/mapping`, {
      ...own.mapping,
      ...{ fps: 24, frame_multiple: 17, frame_offset: 5 },
    });
    await inject('PUT', '/workflow-defaults', { purpose: 'shot_video', workflow_id: own.id });
    const { project } = (await inject('POST', '/projects', { name: 'Film' })).json();
    await inject('POST', `/projects/${project.id}/shots`, {
      request_id: 'r',
      shots: [{ title: 'Drain', description: 'Kai stops at the drain.', duration_s: seconds }],
    });
    const got = ProjectDetail.parse((await inject('GET', `/projects/${project.id}`)).json());
    return { shot: got.shots[0]!, requests: llm.requests };
  }
  const list = async (s: Shot) =>
    ShotBlockouts.parse((await inject('GET', `/shots/${s.id}/blockouts`)).json());
  const ask = async (s: Shot, body: object) => {
    const r = await inject('POST', `/shots/${s.id}/blockouts`, body);
    if (r.statusCode === 202) await app.blockouts.idle();
    return r;
  };
  const codes = async (s: Shot) => {
    const p = Preflight.parse((await inject('GET', `/shots/${s.id}/preflight`)).json());
    return [...p.problems, ...p.warnings].map((x) => x.code);
  };

  it('writes, draws, changes and sends one as a guide', async () => {
    const { shot, requests } = await studio(() => text(retime(CLEAN, 8, 4)));
    const first = await ask(shot, { request: 'Crane down, then circle Kai.' });
    expect(ShotBlockouts.parse(first.json()).versions[0]!.status).toBe('writing');
    const [v] = (await list(shot)).versions;
    expect(v).toMatchObject({ number: 1, status: 'ready', frames: 107, notes: [], error: null });
    expect(v!.camera[0]).toContain('Pedestal Down');
    expect(v!.cast[0]).toMatchObject({ name: 'Kai', color: 'red' });
    expect(String(requests[0]!.system)).toContain('Crane down, then circle Kai.');
    expect(String(requests[0]!.system)).not.toContain('{{');
    for (const url of [v!.video_url!, v!.depth_url!]) {
      const file = path.join(os.tmpdir(), `${v!.id}.mp4`);
      await writeFile(file, (await app.inject({ url })).rawPayload);
      expect(await pictureOf(file)).toEqual({ frames: 107, fps: 24 });
      // Kai is the only red thing in the color clip; the depth clip is gray, near and far.
      const px = lastFrame(file);
      const spread = Array.from({ length: px.length / 3 }, (_, i) => px[i * 3]! - px[i * 3 + 1]!);
      const red = spread.filter((d) => d > 70).length / spread.length;
      if (url === v!.video_url) expect(red).toBeGreaterThan(0.01);
      else {
        expect(red).toBe(0);
        expect(Math.max(...px) - Math.min(...px)).toBeGreaterThan(120);
      }
    }

    const live = BlockoutPlay.parse((await inject('GET', `/blockouts/${v!.id}/scene`)).json());
    expect(live).toMatchObject({ duration_s: 4, w: 896, h: 512 });
    expect(live.scene.people[0]!.name).toBe('Kai');

    // Off until it is switched on; then it goes with the render and into its prompt.
    pod = await startFakeComfy();
    pod.classes = Object.values(H3_GRAPH).map((n) => n.class_type);
    await inject('POST', '/pods', { name: 'Pod', url: pod.url, auth: 'none' });
    await writePrompt(app, shot.id, 'Kai stops.');
    expect(await codes(shot)).not.toContain('BLOCKOUT_PROMPT');
    await inject('PUT', `/shots/${shot.id}/guide`, { blockout_id: v!.id });
    expect(await codes(shot)).toContain('BLOCKOUT_PROMPT');
    await writePrompt(app, shot.id, 'The camera comes down to Kai.');
    expect(await codes(shot)).not.toContain('BLOCKOUT_PROMPT');
    const plan = async () =>
      ShotRender.parse((await inject('GET', `/shots/${shot.id}/render`)).json()).plan.guide;
    expect(await plan()).toBe('Follows blockout 1');
    const job = Job.parse((await inject('POST', `/shots/${shot.id}/submit`, {})).json());
    for (let i = 0; i < 4; i++) {
      await app.dispatcher.tick();
      await app.dispatcher.idle();
    }
    const sent = pod.prompts[0]!.graph;
    expect(sent['4']!.inputs['ref_videos.ref_video_0']).toEqual(['studio_guide_frames', 0]);
    expect(sent['4']!.inputs.length).toBe(107);
    expect(pod.uploads).toContain(sent.studio_guide!.inputs.file);
    expect(sent['2']!.inputs.text).toMatch(/<Video 1> is a plain 3D previs.*red shape is Kai/s);
    const d = JobDetails.parse((await inject('GET', `/jobs/${job.id}/details`)).json());
    expect(d.guide).toMatchObject({ filename: 'blockout_1.mp4' });

    // A change starts from the version it changes, and takes over as the guide.
    expect((await ask(shot, { from_id: v!.id })).statusCode).toBe(400);
    await ask(shot, { request: 'Start higher.', from_id: v!.id });
    const after = await list(shot);
    expect(after.versions[0]).toMatchObject({ number: 2, from_number: 1, status: 'ready' });
    expect(after.guide_id).toBe(after.versions[0]!.id);
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain('The scene now');

    // A new length asks for a fit, which needs no model.
    const asked = requests.length;
    const now = (await inject('GET', `/shots/${shot.id}`)).json() as Shot;
    await inject('PATCH', `/shots/${shot.id}`, { expected_revision: now.revision, duration_s: 5 });
    expect((await list(shot)).guide_problem).toMatch(/another length/);
    expect(await codes(shot)).toContain('BLOCKOUT_LENGTH');
    expect((await inject('POST', `/shots/${shot.id}/submit`, {})).statusCode).toBe(400);
    expect((await inject('POST', `/blockouts/${after.guide_id}/fit`)).statusCode).toBe(202);
    await app.blockouts.idle();
    const fitted = await list(shot);
    expect(fitted.guide_problem).toBeNull();
    expect(fitted.versions[0]).toMatchObject({ frames: 124, duration_s: 5 });
    expect(requests.length).toBe(asked);
    await inject('PUT', `/shots/${shot.id}/guide`, { blockout_id: null });
    expect(await plan()).toBeNull();
  }, 120_000);

  it('gives the model one more try, and keeps the better scene', async () => {
    const bad = change((s) => (s.people[0]!.marks[0]!.z = -90));
    const { shot, requests } = await studio((_, n) =>
      n === 0 ? { content: [{ type: 'text', text: 'Sorry' }] } : text(retime(bad, 8, 4)),
    );
    await ask(shot, {});
    const [v] = (await list(shot)).versions;
    expect(requests.length).toBe(2);
    expect(JSON.stringify(requests[1]!.messages)).toContain('not valid JSON');
    expect(v!.status).toBe('ready');
    expect(v!.notes.join()).toContain('Kai moves faster');
  }, 30_000);

  it('says why it failed, stops when asked, and makes one at a time', async () => {
    let wait: Promise<unknown> = Promise.resolve();
    const { shot } = await studio(async () => {
      await wait;
      return { content: [{ type: 'text', text: '{}' }] };
    });
    await ask(shot, {});
    expect((await list(shot)).versions[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('can draw'),
    });
    let go = () => {};
    wait = new Promise<void>((r) => (go = r));
    const url = `/shots/${shot.id}/blockouts`;
    expect((await inject('POST', url, {})).statusCode).toBe(202);
    expect((await inject('POST', url, {})).statusCode).toBe(409);
    const id = (await list(shot)).versions[0]!.id;
    const stopped = inject('POST', `/blockouts/${id}/cancel`);
    go();
    expect(ShotBlockouts.parse((await stopped).json()).versions[0]).toMatchObject({
      ...{ status: 'failed', error: 'Stopped.' },
    });
    expect((await inject('PUT', `/shots/${shot.id}/guide`, { blockout_id: id })).statusCode).toBe(
      400,
    );
  });
});
