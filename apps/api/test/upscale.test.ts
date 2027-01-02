import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  Film,
  FilmExport,
  Job,
  JobDetails,
  ProjectDetail,
  WorkflowDetail,
  flashSize,
  upscaleSize,
  type Shot,
} from '@studio/shared';
import type { ComfyGraph } from '../src/comfy/graph.js';
import { EXTRA_NODES, PART_CLASS, STUDIO_NODES } from '../src/comfy/joins.js';
import { speedLora, wireDraft } from '../src/comfy/speed.js';
import { FLASH_CLASSES } from '../src/comfy/flashvsr.js';
import { UPSCALE_CORE, UPSCALE_STUDIO, wireUpscale } from '../src/comfy/upscale.js';
import { openDb, type Db } from '../src/db/index.js';
import { jobs } from '../src/db/schema.js';
import { BlobStore } from '../src/lib/blobs.js';
import { H3_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp, writePrompt } from './helpers.js';

const LORA = 'minimax_h3_ref2v_turbo_fusion_8step_v1.0_lite_r32_pruned_comfyui.safetensors';
const MODEL = 'minimax_h3_latent_upscaler_3d_v1_bf16.safetensors';

/** Like the user's workflows: a scheduler, a sampling method and a guider of their own. */
const CUSTOM: ComfyGraph = {
  ...(H3_GRAPH as ComfyGraph),
  '3': {
    class_type: 'MiniMaxH3SigmaShift',
    inputs: { model: ['1', 0], shift_video: 10, shift_audio: 5 },
  },
  '5': {
    class_type: 'SamplerCustomAdvanced',
    inputs: {
      ...{ noise: ['13', 0], guider: ['10', 0], sampler: ['11', 0], sigmas: ['12', 0] },
      latent_image: ['4', 1],
    },
  },
  '10': { class_type: 'BasicGuider', inputs: { model: ['3', 0], conditioning: ['4', 0] } },
  '11': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'res_multistep' } },
  '12': {
    class_type: 'BasicScheduler',
    inputs: { model: ['3', 0], scheduler: 'beta', steps: 20, denoise: 1 },
  },
  '13': { class_type: 'RandomNoise', inputs: { noise_seed: 1 } },
};

describe('the graph', () => {
  it('renders a draft in 8 steps, with the LoRA before the scheduler and the guider', () => {
    const g = wireDraft(CUSTOM, LORA);
    expect(g.studio_draft!.inputs).toEqual({
      ...{ model: ['3', 0], lora_name: LORA, strength_model: 1 },
    });
    expect(g['10']!.inputs.model).toEqual(['studio_draft', 0]);
    expect(g['12']!.inputs).toMatchObject({
      ...{ model: ['studio_draft', 0], steps: 8, scheduler: 'simple' },
    });
    expect(g['11']!.inputs.sampler_name).toBe('euler');
    expect(g['3']!.inputs).toMatchObject({ shift_video: 12, shift_audio: 3 });
    expect(CUSTOM['12']!.inputs.steps).toBe(20);
    // One that has a speed LoRA already is left alone: two of them break the picture.
    const fight = {
      ...CUSTOM,
      '3': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: LORA } },
    } as ComfyGraph;
    expect(wireDraft(fight, LORA)).toBe(fight);
  });

  it('picks the LoRA that fits the model', () => {
    const full = LORA.replace('_pruned', '');
    const info = (...f: string[]) => ({
      LoraLoaderModelOnly: { input: { required: { lora_name: [['x.safetensors', ...f]] } } },
    });
    const on = (unet_name: string) => ({
      '1': { class_type: 'UNETLoader', inputs: { unet_name } },
    });
    expect(speedLora(info(LORA, full), on('h3_pruned_int8.safetensors'))).toBe(LORA);
    expect(speedLora(info(LORA, full), on('h3.safetensors'))).toBe(full);
    expect(speedLora(info(LORA), on('singularity_v3.safetensors'))).toBe(LORA);
    expect(speedLora(info(), on('h3.safetensors'))).toBeNull();
  });

  const parts = { model: MODEL, width: 1920, height: 1088, take: { name: 't.safetensors' } };

  it('upscales with only the last steps, and in parts when the clip is long', () => {
    const g = wireUpscale(wireDraft(CUSTOM, LORA), { ...parts, frames: 243 });
    expect(g.studio_late!.inputs).toEqual({ sigmas: ['12', 0], step: 7 });
    expect(g['5']!.inputs).toMatchObject({
      sigmas: ['studio_late', 1],
      latent_image: ['studio_refine', 0],
    });
    expect(g.studio_refine!.inputs).toEqual({
      latent: ['4', 1],
      take_latent: ['studio_upscale', 0],
    });
    expect(g.studio_upscale!.inputs).toEqual({
      ...{ model: ['studio_upscaler', 0], samples: ['studio_take', 0], width: 1920, height: 1088 },
    });
    expect(g.studio_windows!.inputs).toMatchObject({ context_length: 124, context_overlap: 39 });
    expect(g['10']!.inputs.model).toEqual(['studio_windows', 0]);
    // A full render does the last 2 or 3 of its 20.
    const full = wireUpscale(CUSTOM, { ...parts, frames: 124 });
    expect(full.studio_late!.inputs.step).toBe(18);
    expect(full.studio_windows).toBeUndefined();
  });

  it('sizes a take to fill full HD, in multiples of 32 and at most twice as big', () => {
    const to = (width: number, height: number, shape: '16:9' | '9:16' | '1:1' | '2.39:1') =>
      Object.values(upscaleSize({ width, height }, shape) ?? {}).join('x');
    expect(to(960, 544, '16:9')).toBe('1920x1088');
    expect(to(1344, 768, '16:9')).toBe('2016x1152');
    expect(to(544, 960, '9:16')).toBe('1088x1920');
    expect(to(832, 480, '16:9')).toBe('1664x960');
    expect(to(1920, 1088, '16:9')).toBe('');
    for (const [w, h, s] of [
      [1280, 720, '16:9'],
      [1536, 640, '2.39:1'],
      [1024, 1024, '1:1'],
      [640, 640, '1:1'],
    ] as const) {
      const z = upscaleSize({ width: w, height: h }, s)!;
      expect([z.width % 32, z.height % 32]).toEqual([0, 0]);
      expect(Math.abs(z.width / z.height / (w / h) - 1)).toBeLessThan(0.01);
      expect(z.width).toBeLessThanOrEqual(w * 2);
    }
  });
});

let app: FastifyInstance;
let pod: FakeComfy;
let pid: string;
let db: Db;
let dataDir: string;
afterEach(async () => {
  await app?.close();
  await pod?.close();
});
const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object });

async function settle(id: string) {
  const get = async () => Job.parse((await inject('GET', `/jobs/${id}`)).json());
  for (let i = 0; i < 10; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
    if (['succeeded', 'failed'].includes((await get()).status)) break;
  }
  return get();
}

/** Two shots with prompts, a workflow of 20 steps, and a pod that has everything. */
async function studio() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  const graph = {
    ...H3_GRAPH,
    '5': { ...H3_GRAPH['5'], inputs: { ...H3_GRAPH['5'].inputs, steps: 20, denoise: 1 } },
  };
  const file = JSON.stringify({ name: 'H3', purpose: 'shot_video', graph });
  await writeFile(path.join(dir, 'h3.json'), file);
  const opts = { dispatcher: { autostart: false, nodeCheckMs: 0 } };
  db = openDb(path.join(dir, 'studio.db'));
  dataDir = dir;
  app = await makeApp({ BUILTIN_WORKFLOWS_DIR: dir, DATA_DIR: dir }, { ...opts, db });
  const fam = (await inject('GET', '/workflows')).json()[0];
  const own = WorkflowDetail.parse(
    (await inject('POST', `/workflows/${fam.latest.id}/duplicate`, {})).json(),
  );
  await inject('PUT', `/workflows/${own.id}/mapping`, {
    ...own.mapping,
    ...{ fps: 24, frame_multiple: 17, frame_offset: 5 },
  });
  await inject('PUT', '/workflow-defaults', { purpose: 'shot_video', workflow_id: own.id });
  pod = await startFakeComfy();
  pod.classes = Object.values(H3_GRAPH).map((n) => n.class_type as string);
  pod.classes.push(...STUDIO_NODES, ...EXTRA_NODES, PART_CLASS, 'LoraLoaderModelOnly');
  pod.classes.push(...UPSCALE_CORE, ...UPSCALE_STUDIO);
  pod.nodeInputs.LoraLoaderModelOnly = { lora_name: [[LORA]] };
  pod.nodeInputs.LatentUpscaleModelLoader = { model_name: ['COMBO', { options: [MODEL] }] };
  await inject('POST', '/pods', { name: 'Pod', url: pod.url, auth: 'none' });
  const made = { name: 'Countdown', frame_shape: '16:9', pattern: 'takes' };
  pid = (await inject('POST', '/projects', made)).json().project.id;
  await inject('POST', `/projects/${pid}/shots`, {
    request_id: 'r',
    shots: ['Grate', 'Kai'].map((title) => ({ title, description: `${title}.` })),
  });
  const { shots } = ProjectDetail.parse((await inject('GET', `/projects/${pid}`)).json());
  for (const s of shots) await writePrompt(app, s.id, 'Rain falls.');
  return shots as [Shot, Shot];
}

const SMALL = { size: { width: 960, height: 544 } };
async function render(s: Shot, body: object = SMALL) {
  const r = await inject('POST', `/shots/${s.id}/submit`, body);
  expect(r.statusCode, r.body).toBe(202);
  const j = await settle(r.json().id);
  expect(j.status, j.waiting_reason ?? '').toBe('succeeded');
  await inject('PUT', `/shots/${s.id}/cut`, { job_id: j.id });
  return j;
}
const upscale = (j: Job, body?: object) => inject('POST', `/jobs/${j.id}/upscale`, body);
const code = (r: { json: () => unknown }) => (r.json() as { detail: { code: string } }).detail.code;
const sent = () => pod.prompts.at(-1)!.graph;

describe('drafts', () => {
  it('render in 8 steps when asked or by the setting, and again the same way', async () => {
    const [a] = await studio();
    const plain = await render(a);
    expect(plain.draft).toBe(false);
    expect(sent().studio_draft).toBeUndefined();
    const draft = await render(a, { ...SMALL, draft: true });
    expect(draft.draft).toBe(true);
    expect(sent()['5']!.inputs).toMatchObject({ steps: 8, model: ['studio_draft', 0] });
    const again = Job.parse(
      (await inject('POST', `/jobs/${draft.id}/redo`, { same_seed: true })).json(),
    );
    expect(again).toMatchObject({ draft: true, seed: draft.seed });
    await settle(again.id);
    await inject('PUT', '/settings/system', { draft_shots: true });
    // With no size asked for, a draft is small too.
    expect(await render(a, {})).toMatchObject({ draft: true, width: 960, height: 544 });
    expect((await render(a, { ...SMALL, draft: false })).draft).toBe(false);
  });

  it('wait, and say what to do, while the pod has no speed LoRA', async () => {
    const [a] = await studio();
    pod.nodeInputs.LoraLoaderModelOnly = { lora_name: [[]] };
    const r = await inject('POST', `/shots/${a.id}/submit`, { draft: true });
    const waits = await settle(r.json().id);
    expect(waits.status).toBe('queued');
    expect(waits.waiting_reason).toContain('get-draft-files.sh');
    pod.nodeInputs.LoraLoaderModelOnly = { lora_name: [[LORA]] };
    expect((await settle(waits.id)).status).toBe('succeeded');
  });
});

describe('upscaling a take', () => {
  it('draws the picked draft bigger, and the film plays it', async () => {
    const [a] = await studio();
    const take = await render(a, { ...SMALL, draft: true });
    const r = await upscale(take);
    expect(r.statusCode, r.body).toBe(202);
    expect(code(await upscale(take))).toBe('UPSCALED');
    const takes = `/shots/${a.id}/takes`;
    const busy = await inject('DELETE', takes, { job_ids: [take.id] });
    expect(code(busy)).toBe('UPSCALING');
    const up = await settle(r.json().id);
    expect(up).toMatchObject({
      ...{ kind: 'upscale', status: 'succeeded', type: 'shot', shot_id: a.id, has_data: true },
      ...{ width: 1920, height: 1088, seed: take.seed, prompt: take.prompt, frames: 124 },
    });
    expect(up.label).toMatch(/^Upscale: S1-C1/);
    const g = sent();
    expect(g['4']!.inputs).toMatchObject({ width: 1920, height: 1088 });
    expect(g['5']).toMatchObject({
      class_type: 'KSamplerAdvanced',
      inputs: { steps: 8, start_at_step: 7, noise_seed: take.seed, add_noise: 'enable' },
    });
    expect(g['5']!.inputs).not.toHaveProperty('denoise');
    expect(pod.uploads).toContain(g.studio_take!.inputs.take);
    expect(g.studio_save!.inputs.latent).toEqual(['5', 0]);
    const d = await inject('GET', `/jobs/${up.id}/details`);
    expect(JobDetails.parse(d.json()).graph_source).toBe('sent');

    // It isn't another take: the shot keeps the one it had, with a bigger copy.
    const list = (await inject('GET', takes)).json().map((j: unknown) => Job.parse(j)) as Job[];
    expect(list.map((j) => j.id)).toEqual([take.id]);
    expect(list[0]!.upscaled).toMatchObject({ job_id: up.id, status: 'succeeded', width: 1920 });
    expect(list[0]!.upscaled!.url).toBeTruthy();

    const back = Job.parse((await inject('DELETE', `/jobs/${take.id}/upscale`)).json());
    expect(back.upscaled).toBeNull();
    // Deleting a take deletes its copy.
    const next = await settle((await upscale(take)).json().id);
    expect((await inject('DELETE', takes, { job_ids: [take.id] })).statusCode).toBeLessThan(300);
    expect((await inject('GET', `/jobs/${next.id}`)).statusCode).toBe(404);
  });

  it('holds the frames it shares with a joined take that is upscaled', async () => {
    const [a, b] = await studio();
    await inject('PUT', `/shots/${b.id}/join`, { start: true });
    await writePrompt(app, b.id, 'Rain falls.');
    const first = await render(a);
    const second = await render(b, {});
    const early = await upscale(first);
    const waits = Job.parse((await upscale(second)).json());
    expect(waits.waiting_reason).toContain('Waiting for the upscale');
    await settle(early.json().id);
    expect((await settle(waits.id)).status).toBe('succeeded');
    const g = sent();
    expect(g.studio_hold).toBeUndefined();
    expect(g.studio_refine!.inputs).toMatchObject({ start_drop: 17 });
    expect(pod.uploads).toContain(g.studio_refine!.inputs.start_take);
  });

  it('says what the pod lacks, and what can’t be upscaled', async () => {
    const [a] = await studio();
    const take = await render(a);
    const has = pod.classes;
    pod.classes = has.filter((c) => !UPSCALE_STUDIO.includes(c));
    // The studio looks at the pod again for the upscale, and finds the nodes gone.
    await inject('POST', `/pods/${(await inject('GET', '/pods')).json()[0].id}/check`, {});
    const { id } = (await upscale(take)).json();
    expect((await settle(id)).waiting_reason).toContain('too old');
    pod.classes = has;
    pod.failNext = true;
    expect((await settle(id)).status).toBe('failed');
    // A failed one can be tried again.
    const again = await inject('POST', `/jobs/${id}/redo`, {});
    expect((await settle(again.json().id)).status).toBe('succeeded');
    const big = await render(a, { size: { width: 1920, height: 1088 } });
    expect(code(await upscale(big))).toBe('BIG_ENOUGH');
  });
});

describe('upscaling with FlashVSR', () => {
  it('makes a take twice as big, or 1.5 times one that is full HD', () => {
    const to = (width: number, height: number, shape: '16:9' | '2.39:1') =>
      Object.values(flashSize({ width, height }, shape) ?? {}).join('x');
    expect(to(1344, 768, '16:9')).toBe('2688x1536');
    expect(to(960, 544, '16:9')).toBe('1920x1088');
    expect(to(1920, 1088, '16:9')).toBe('2880x1632');
    expect(to(1536, 640, '2.39:1')).toBe('3072x1280');
    expect(to(2688, 1536, '16:9')).toBe('');
  });

  it('uses only the finished video, and nothing of the take’s own workflow', async () => {
    const [a] = await studio();
    const take = await render(a);
    db.update(jobs).set({ takeData: null }).where(eq(jobs.id, take.id)).run();
    const id = (await upscale(take, { method: 'flash_action' })).json().id as string;
    const waits = await settle(id);
    expect(waits.waiting_reason).toContain('get-flashvsr.sh');
    const before = JobDetails.parse((await inject('GET', `/jobs/${id}/details`)).json());
    const groups = (await inject('GET', '/queue/groups')).json();
    expect(groups).toMatchObject([{ models: ['FlashVSR'], queued: 1, pods: [{ fits: false }] }]);
    expect(before.graph_source).toBe('rebuilt');
    // A pod with FlashVSR alone is enough: it doesn't need H3 for this.
    pod.classes = [...FLASH_CLASSES, 'LoadVideo', 'SaveVideo'];
    await inject('POST', `/pods/${(await inject('GET', '/pods')).json()[0].id}/check`, {});
    const up = await settle(id);
    expect(up).toMatchObject({ status: 'succeeded', width: 1920, height: 1088, frames: 124 });
    expect(up.label).toMatch(/^Upscale with FlashVSR: S1-C1/);
    const g = sent();
    expect(Object.keys(g)).toHaveLength(5);
    expect(g.studio_flash_model!.inputs).toMatchObject({ mode: 'base', auto_download: false });
    expect(g.studio_flash_options!.inputs).toMatchObject({ temporal_compression: 2 });
    expect(g.studio_flash!.inputs).toMatchObject({ scale: 2, seed: take.seed });
    expect(pod.uploads).toContain(g.studio_flash_take!.inputs.file);
    // What the Queue showed before it was sent is what was sent.
    expect(before.graph).toMatchObject({
      ...{ studio_flash: g.studio_flash, studio_flash_options: g.studio_flash_options },
    });
    const [shown] = (await inject('GET', `/shots/${a.id}/takes`)).json() as Job[];
    expect(shown!.upscaled).toMatchObject({ method: 'flash_action', width: 1920 });
    expect(shown!.upscaled!.url).toBeTruthy();
  });

  it('tries again the same way, and refuses a way it doesn’t know', async () => {
    const [a] = await studio();
    pod.classes.push(...FLASH_CLASSES);
    const take = await render(a);
    expect((await upscale(take, { method: 'bigger' })).statusCode).toBe(422);
    pod.failNext = true;
    const { id } = (await upscale(take, { method: 'flash' })).json();
    expect((await settle(id)).status).toBe('failed');
    const again = await settle((await inject('POST', `/jobs/${id}/redo`, {})).json().id);
    expect(again.status).toBe('succeeded');
    expect(sent().studio_flash_model!.inputs.mode).toBe('turbo');
  });
});

describe('upscaling the film', () => {
  /** A length, which the fake pod's clips don't have. */
  const measured = () =>
    db
      .update(jobs)
      .set({ clipS: 124 / 24 })
      .run();
  const states = async () =>
    Film.parse((await inject('GET', `/projects/${pid}/film`)).json()).shots.map(
      (s) => s.clip?.upscale?.state,
    );
  const all = (method = 'POST', body?: object) => inject(method, `/projects/${pid}/upscale`, body);

  it('does every clip from its saved latent, joined shots in order, and saves both files', async () => {
    const [a, b] = await studio();
    // The first shot ends on the second, so the second is rendered and upscaled first.
    await inject('PUT', `/shots/${a.id}/join`, { end: true });
    await writePrompt(app, a.id, 'Rain falls.');
    const second = await render(b);
    const first = await render(a, {});
    measured();
    expect(await states()).toEqual(['can', 'can']);
    const r = await all();
    expect(r.statusCode, r.body).toBe(202);
    const list = (r.json() as unknown[]).map((j) => Job.parse(j));
    expect(list.map((j) => j.shot_id)).toEqual([b.id, a.id]);
    expect(code(await all())).toBe('NOTHING_TO_UPSCALE');
    expect(await states()).toEqual(['busy', 'busy']);
    for (const j of list) await settle(j.id);
    const g = sent();
    expect(g['5']!.inputs.noise_seed).toBe(first.seed);
    expect(g.studio_refine!.inputs).toMatchObject({ end_skip: 0 });
    expect(pod.uploads).toContain(g.studio_refine!.inputs.end_take);
    expect(await states()).toEqual(['full', 'full']);
    // The clip and the latent are on this computer, and the ones they were made from still are.
    const blobs = new BlobStore(path.join(dataDir, 'blobs'));
    for (const id of [second.id, first.id, ...list.map((j) => j.id)]) {
      const row = db.select().from(jobs).where(eq(jobs.id, id)).get()!;
      expect(existsSync(blobs.pathOf(row.outputs[0]!.sha256))).toBe(true);
      expect(existsSync(blobs.pathOf(row.takeData!.sha256))).toBe(true);
    }
  });

  it('leaves out takes with no saved latent, and says so', async () => {
    const [a, b] = await studio();
    const take = await render(a);
    await render(b);
    measured();
    db.update(jobs).set({ takeData: null }).where(eq(jobs.id, take.id)).run();
    expect(code(await upscale(take))).toBe('NO_TAKE_DATA');
    expect(await states()).toEqual(['cannot', 'can']);
    const list = (await all()).json() as Job[];
    expect(list.map((j) => j.shot_id)).toEqual([b.id]);
    // FlashVSR needs no latent, so it does the one H3 can't.
    const flash = (await all('POST', { method: 'flash' })).json() as Job[];
    expect(flash.map((j) => j.shot_id)).toEqual([a.id]);
    expect((await all('DELETE')).statusCode).toBe(204);
    expect(Job.parse((await inject('GET', `/jobs/${list[0]!.id}`)).json()).status).toBe('canceled');
    expect(await states()).toEqual(['cannot', 'can']);
  });

  it('ends the ones that wait for a copy that failed', async () => {
    const [a, b] = await studio();
    await inject('PUT', `/shots/${b.id}/join`, { start: true });
    await writePrompt(app, b.id, 'Rain falls.');
    await render(a);
    await render(b, {});
    measured();
    const list = (await all()).json() as Job[];
    pod.failNext = true;
    await settle(list[0]!.id);
    const last = await settle(list[1]!.id);
    expect(last).toMatchObject({ status: 'failed' });
    expect(last.error).toContain('that upscale failed');
    expect(await states()).toEqual(['can', 'can']);
  });
});

it('plays upscaled takes in the film and exports it in full HD', async () => {
  const { filmApp, makeClip } = await import('./film-helpers.js');
  const { ffmpeg } = await import('../src/render/ffmpeg.js');
  const s = await filmApp(['One'], 1);
  app = s.app;
  const take = await s.take(0, await makeClip({ frames: 24 }));
  const small = Film.parse((await s.inject('GET', `/projects/${s.project.id}/film`)).json());
  expect(small.shots[0]!.clip!.upscaled).toBeUndefined();
  // Stands in for the upscale of the first take.
  const copy = await s.take(0, await makeClip({ frames: 24, size: '640x360' }));
  s.db
    .update(jobs)
    .set({ kind: 'upscale', shotId: null, upscaleOf: take })
    .where(eq(jobs.id, copy))
    .run();
  const big = Film.parse((await s.inject('GET', `/projects/${s.project.id}/film`)).json());
  expect(big.shots[0]!).toMatchObject({ takes: 1, clip: { job_id: take, upscaled: true } });
  expect(big.shots[0]!.clip!.url).not.toBe(small.shots[0]!.clip!.url);
  const size = async (body?: object) => {
    const r = await s.inject('POST', `/projects/${s.project.id}/exports`, body);
    const e = FilmExport.parse(r.json());
    await s.app.exporter.run();
    const log = await ffmpeg(['-i', path.join(s.dataDir, 'exports', e.name)], { okCodes: [0, 1] });
    return /h264.*?(\d{3,}x\d{3,})/.exec(log)![1];
  };
  expect(await size()).toBe('1920x1080');
  expect(await size({ size: 'usual' })).toBe('1280x720');
  // A copy that fills 1440p makes that the film's size.
  s.db.update(jobs).set({ width: 2688, height: 1536 }).where(eq(jobs.id, copy)).run();
  expect(await size()).toBe('2560x1440');
});
