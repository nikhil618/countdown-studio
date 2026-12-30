import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  Film,
  Job,
  JobDetails,
  Preflight,
  ProjectDetail,
  ShotRender,
  StageResult,
  WorkflowDetail,
  type CreateShotsBody,
  type Shot,
} from '@studio/shared';
import { EXTRA_NODES, PART_CLASS, STUDIO_NODES, wireTakes } from '../src/comfy/joins.js';
import { wireSpeed } from '../src/comfy/speed.js';
import { jobs } from '../src/db/schema.js';
import { cutBrief } from '../src/llm/cutbrief.js';
import { joinBrief } from '../src/llm/joinbrief.js';
import { getLlmSettings } from '../src/llm/settings.js';
import { writePromptSections } from '../src/llm/tools.js';
import { getShot } from '../src/store/shots.js';
import { fakeLlm } from './fake-llm.js';
import { filmApp, makeClip } from './film-helpers.js';
import { makeApp, multipart, png, writePrompt } from './helpers.js';
import { H3_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';

let app: FastifyInstance;
let pod: FakeComfy;
let pid: string;

afterEach(async () => {
  await app?.close();
  await pod?.close();
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object });
const shots = async () =>
  ProjectDetail.parse((await inject('GET', `/projects/${pid}`)).json()).shots;
const codeOf = (r: { json: () => unknown }) =>
  (r.json() as { detail: { code: string } }).detail.code;

/** A project of two shots, an H3 workflow and a pod, with or without the studio's nodes. */
async function studio({ nodes = true, graph = H3_GRAPH as object } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  await writeFile(
    path.join(dir, 'h3.json'),
    JSON.stringify({ name: 'H3', purpose: 'shot_video', graph }),
  );
  app = await makeApp(
    { BUILTIN_WORKFLOWS_DIR: dir },
    { dispatcher: { autostart: false, nodeCheckMs: 0 } },
  );
  const fam = (await inject('GET', '/workflows')).json()[0];
  const own = WorkflowDetail.parse(
    (await inject('POST', `/workflows/${fam.latest.id}/duplicate`, {})).json(),
  );
  const mapped = await inject('PUT', `/workflows/${own.id}/mapping`, {
    ...own.mapping,
    ...{ fps: 24, frame_multiple: 17, frame_offset: 5 },
  });
  expect(mapped.statusCode).toBe(200);
  await inject('PUT', '/workflow-defaults', { purpose: 'shot_video', workflow_id: own.id });
  pod = await startFakeComfy();
  const has = Object.values(H3_GRAPH).map((n) => n.class_type as string);
  pod.classes = nodes ? [...has, ...STUDIO_NODES] : has;
  await inject('POST', '/pods', { name: 'Pod', url: pod.url, auth: 'none' });
  pid = (
    await inject('POST', '/projects', { name: 'Countdown', frame_shape: '16:9', pattern: 'takes' })
  ).json().project.id;
  return add({ shots: ['Grate', 'Kai'].map((title) => ({ title, description: `${title}.` })) });
}

let requests = 0;
async function add(body: Omit<CreateShotsBody, 'request_id'>): Promise<Shot[]> {
  const r = await inject('POST', `/projects/${pid}/shots`, {
    request_id: `r${++requests}`,
    ...body,
  });
  expect(r.body).toContain('shots');
  return shots();
}

const join = (s: Shot, body: object) => inject('PUT', `/shots/${s.id}/join`, body);
const submit = (s: Shot, body = {}) => inject('POST', `/shots/${s.id}/submit`, body);

async function settle(id: string) {
  for (let i = 0; i < 10; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
    const j = Job.parse((await inject('GET', `/jobs/${id}`)).json());
    if (['succeeded', 'failed'].includes(j.status)) return j;
  }
  return Job.parse((await inject('GET', `/jobs/${id}`)).json());
}

/** Renders a shot and puts the take in the cut. */
async function render(s: Shot, body = {}) {
  const r = await submit(s, body);
  expect(r.statusCode, r.body).toBe(202);
  const j = await settle(r.json().id);
  expect(j.status).toBe('succeeded');
  await inject('PUT', `/shots/${s.id}/cut`, { job_id: j.id });
  return { job: j, graph: pod.prompts.at(-1)!.graph };
}

describe('take data', () => {
  it('is saved with the clip of every H3 take', async () => {
    const [a] = (await studio()) as [Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    const { job, graph } = await render(a);
    expect(job).toMatchObject({ has_data: true, joins: null, frames: 124 });
    expect(job.outputs.map((o) => o.mime)).toEqual(['video/mp4']);
    expect(graph.studio_save).toMatchObject({ inputs: { latent: ['5', 0] } });
    expect(graph.studio_hold).toBeUndefined();
  });

  it('is left out, with the clip kept, when the pod lacks the nodes or lost the file', async () => {
    const [a] = (await studio({ nodes: false })) as [Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    const plain = await render(a);
    expect(plain.job.has_data).toBe(false);
    expect(plain.graph.studio_save).toBeUndefined();

    // Found by itself once the nodes are there.
    pod.classes.push(...STUDIO_NODES);
    expect((await render(a)).job.has_data).toBe(true);
    pod.lostTakes = true;
    expect((await render(a)).job.has_data).toBe(false);
  });

  it('leaves other workflows as they are', () => {
    const other = { '1': { class_type: 'KSampler', inputs: { latent_image: ['2', 0] } } };
    expect(wireTakes(other as never, { save: true })).toBe(other);
  });
});

describe('joining shots', () => {
  it('carries a shot on from the end of the one before', async () => {
    const [a, b] = (await studio()) as [Shot, Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    await writePrompt(app, b.id, 'Kai walks.');
    const joined = (await join(b, { start: true })).json();
    expect(joined.join).toMatchObject({ kind: 'continues', state: 'waiting' });
    expect(codeOf(await submit(b))).toBe('JOIN_NO_TAKE');

    const first = await render(a, { size: { width: 848, height: 480 } });
    expect((await shots())[1]!.join!.state).toBe('ready');
    // Its prompt was written for a cut.
    const stop = await submit(b);
    expect(stop.statusCode).toBe(400);
    expect(stop.body).toContain('JOIN_PROMPT');
    await writePrompt(app, b.id, 'The same rain. Kai walks in.');
    expect(codeOf(await submit(b, { size: { width: 1280, height: 720 } }))).toBe('JOIN_SIZE');
    // 848 isn't a multiple of 32; the joined shot keeps the size, and says why.
    const check = (await app.inject({ method: 'GET', url: `/api/shots/${b.id}/preflight` })).json();
    expect(check.warnings.find((w: { code: string }) => w.code === 'SIZE_NOT_32').message).toBe(
      `848×480 isn't in multiples of 32, which H3 expects. ${b.code} keeps it because it joins a take of that size; render that take again at a size like 1344×768 to change both.`,
    );
    const free = (await app.inject({ method: 'GET', url: `/api/shots/${a.id}/preflight` })).json();
    expect(free.warnings.map((w: { code: string }) => w.code)).not.toContain('SIZE_NOT_32');

    const { job, graph } = await render(b);
    expect(job).toMatchObject({
      ...{ width: 848, height: 480, frames: 141, has_data: true },
      joins: { after: { job_id: first.job.id, shot_id: a.id }, before: null, look: null },
    });
    const name = graph.studio_hold!.inputs.start_take as string;
    expect(name).toMatch(/^studio\/[0-9a-f]+\.safetensors$/);
    expect(pod.uploads).toContain(name);
    expect(graph.studio_hold!.inputs).toEqual({
      ...{ latent: ['4', 1], start_take: name, start_drop: 17, start_sound: 17 },
    });
    expect(graph['5']!.inputs.latent_image).toEqual(['studio_hold', 0]);
    expect((await shots())[1]!.join!.state).toBe('joined');

    const d = JobDetails.parse((await inject('GET', `/jobs/${job.id}/details`)).json());
    expect(d.takes).toEqual([{ end: 'start', pod_filename: name }]);

    // Another take of the first shot breaks the join until the second is made again.
    await render(a, { size: { width: 848, height: 480 } });
    expect((await shots())[1]!.join!.state).toBe('stale');
  });

  it('leads a new shot into the start of one already rendered', async () => {
    const [a] = (await studio()) as [Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    const later = await render(a);
    const all = await add({
      before_shot_id: a.id,
      one_take: true,
      shots: [{ title: 'Clouds', description: 'Clouds gather.' }],
    });
    expect(all.map((s) => s.title)).toEqual(['Clouds', 'Grate', 'Kai']);
    expect(all[1]!.join).toMatchObject({ kind: 'led_into', state: 'ready' });
    await writePrompt(app, all[0]!.id, 'Clouds, then the grate.');
    const { job, graph } = await render(all[0]!);
    expect(job.joins).toEqual({
      ...{ after: null, look: null },
      before: { job_id: later.job.id, shot_id: a.id },
    });
    expect(graph.studio_hold!.inputs).toMatchObject({ end_skip: 0 });
    expect(graph.studio_hold!.inputs.start_take).toBeUndefined();
    expect((await shots())[1]!.join!.state).toBe('joined');
  });

  it('fills the gap between two takes, with both of their ends held', async () => {
    const [a, b] = (await studio()) as [Shot, Shot];
    const kai = await app.inject({
      ...{ method: 'POST', url: '/api/library/import' },
      ...multipart(
        { kind: 'character', name: 'Kai', project_id: pid },
        { name: 'kai.png', type: 'image/png', data: png(1) },
      ),
    });
    await inject('PUT', `/shots/${a.id}/materials`, {
      expected_revision: a.revision,
      refs: [{ asset_id: kai.json().asset.id, role: 'picture' }],
    });
    await writePrompt(app, a.id, '<Subject 1> in the rain.');
    await writePrompt(app, b.id, 'Kai walks.');
    const all = await add({
      ...{ after_shot_id: a.id, before_shot_id: b.id, one_take: true },
      shots: [{ title: 'Between', description: 'He turns.' }],
    });
    const mid = all[1]!;
    expect(mid.refs.map((r) => r.name)).toEqual(['Kai']);
    expect([mid.join?.kind, all[2]!.join?.kind]).toEqual(['continues', 'led_into']);
    // This graph has no picture slot.
    await inject('PUT', `/shots/${mid.id}/materials`, {
      expected_revision: mid.revision,
      refs: [],
    });
    await inject('PUT', `/shots/${a.id}/materials`, { expected_revision: 3, refs: [] });
    await writePrompt(app, a.id, 'Rain.');
    await render(a);
    await render(b);
    await writePrompt(app, mid.id, 'He turns.');
    const { job, graph } = await render(mid);
    expect(job.frames).toBe(175);
    expect(graph.studio_hold!.inputs).toMatchObject({ start_drop: 17, end_skip: 0 });
    expect((await shots()).slice(1).map((s) => s.join!.state)).toEqual(['joined', 'joined']);
  });

  it('forgets a join when another shot comes between, or the shot moves first', async () => {
    const [a, b] = (await studio()) as [Shot, Shot];
    await join(b, { start: true });
    const all = await add({
      after_shot_id: a.id,
      shots: [{ title: 'Cutaway', description: 'A cat.' }],
    });
    expect(all[2]!.join).toBeNull();
    expect(codeOf(await join(all[0]!, { start: true }))).toBe('NO_SHOT_BESIDE');
    const bad = await inject('POST', `/projects/${pid}/shots`, {
      ...{ request_id: 'x', after_shot_id: a.id, before_shot_id: b.id },
      shots: [{ title: 'No', description: '' }],
    });
    expect(bad.statusCode).toBe(400);
  });

  it('sets only the open shot’s ends, and leaves an end its neighbour set', async () => {
    const [a, b] = (await studio()) as [Shot, Shot];
    await join(a, { end: true });
    expect((await shots()).map((s) => s.join?.kind)).toEqual([undefined, 'led_into']);
    // S1-C1 is the one to be made again, so S1-C2 can't take the join over or undo it.
    const taken = await join(b, { start: true });
    expect(codeOf(taken)).toBe('JOINED_BY_OTHER');
    expect(taken.body).toContain('Change that on S1-C1 first.');
    await join(b, { start: false });
    expect((await shots())[1]!.join?.kind).toBe('led_into');
    await join(a, { end: false });
    await join(b, { start: true });
    expect((await shots())[1]!.join?.kind).toBe('continues');
    expect(codeOf(await join(b, { end: true }))).toBe('NO_SHOT_BESIDE');
  });

  it('joins a take without saved data from its video, on a pod with the newer nodes', async () => {
    const [a, b] = (await studio({ nodes: false })) as [Shot, Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    await join(b, { start: true });
    await writePrompt(app, b.id, 'Kai walks.');
    await render(a);
    expect((await shots())[1]!.join!.state).toBe('ready');

    pod.classes.push(...STUDIO_NODES);
    const r = await submit(b);
    expect(r.statusCode, r.body).toBe(202);
    const j = await settle(r.json().id);
    expect(j.status).toBe('queued');
    expect(j.waiting_reason).toContain('too old');
    pod.classes.push(...EXTRA_NODES);
    expect((await settle(j.id)).status).toBe('succeeded');

    const { graph } = pod.prompts.at(-1)!;
    const clip = graph.studio_read_start!.inputs.clip as string;
    expect(clip).toMatch(/\.mp4$/);
    expect(pod.uploads).toContain(clip);
    expect(graph.studio_read_start!.inputs).toEqual({
      ...{ clip, vae: ['1', 2], audio_vae: ['1', 3], start: -39, frames: 39 },
    });
    expect(graph.studio_hold!.inputs).toEqual({
      ...{ latent: ['4', 1], start_latent: ['studio_read_start', 0] },
      ...{ start_drop: 17, start_sound: 17 },
    });
  });

  it('can’t read a video with a workflow that has no H3 VAE', async () => {
    const graph = structuredClone(H3_GRAPH) as Record<string, { inputs: object }>;
    for (const id of ['4', '7']) {
      const { vae: _, audio_vae: __, ...rest } = graph[id]!.inputs as Record<string, unknown>;
      graph[id]!.inputs = rest;
    }
    const [a, b] = (await studio({ nodes: false, graph })) as [Shot, Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    await join(b, { start: true });
    await writePrompt(app, b.id, 'Kai walks.');
    await render(a);
    expect(codeOf(await submit(b))).toBe('JOIN_WORKFLOW');
    const check = Preflight.parse((await inject('GET', `/shots/${b.id}/preflight`)).json());
    expect(check.problems.map((p) => p.code)).toContain('JOIN_WORKFLOW');
  });

  it('holds the look of the first take of a chain, only while switched on', async () => {
    const [a, b] = (await studio()) as [Shot, Shot];
    pod.classes.push(...EXTRA_NODES);
    const all = await add({ shots: [{ title: 'Street', description: 'A street.' }] });
    const c = all[2]!;
    for (const s of [b, c]) await join(s, { start: true });
    for (const s of [a, b, c]) await writePrompt(app, s.id, 'Rain falls.');
    const first = await render(a);
    expect((await render(b)).graph.studio_look).toBeUndefined();
    expect((await join(c, { hold_look: true })).json()).toMatchObject({
      ...{ hold_look: true, join: { kind: 'continues' } },
    });
    expect((await shots()).map((s) => s.hold_look)).toEqual([false, false, true]);

    const { job, graph } = await render(c);
    expect(job.joins!.look).toEqual({ job_id: first.job.id, shot_id: a.id });
    const look = graph.studio_look!.inputs;
    expect(look).toEqual({
      ...{ latent: ['5', 0], held_start: true, held_end: false, look_take: look.look_take },
    });
    expect(look.look_take).not.toBe(graph.studio_hold!.inputs.start_take);
    // The picture and the saved data are both the corrected ones.
    expect(graph['7']!.inputs.samples).toEqual(['studio_look', 0]);
    expect(graph.studio_save!.inputs.latent).toEqual(['studio_look', 0]);
    const d = JobDetails.parse((await inject('GET', `/jobs/${job.id}/details`)).json());
    expect(d.takes.map((t) => t.end)).toEqual(['start', 'look']);
  });

  it('waits for a pod that can join', async () => {
    const [a, b] = (await studio()) as [Shot, Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    await join(b, { start: true });
    await writePrompt(app, b.id, 'Kai walks.');
    // With data but on a pod without the nodes, the render waits and says why.
    await render(a);
    pod.classes = pod.classes.filter((c) => !STUDIO_NODES.includes(c));
    const [p] = (await inject('GET', '/pods')).json();
    await inject('POST', `/pods/${p.id}/check`, {});
    const r = await submit(b);
    expect(r.statusCode, r.body).toBe(202);
    const j = await settle(r.json().id);
    expect(j).toMatchObject({ status: 'queued' });
    expect(j.waiting_reason).toContain('countdown_continuity');
    pod.classes.push(...STUDIO_NODES);
    expect((await settle(j.id)).status).toBe('succeeded');
  });
});

describe('a joined run sent at once', () => {
  /** Three shots in one take, all with prompts. */
  async function run() {
    const [a, b] = (await studio()) as [Shot, Shot];
    const c = (await add({ shots: [{ title: 'Street', description: 'A street.' }] }))[2]!;
    for (const s of [b, c]) await join(s, { start: true });
    for (const s of [a, b, c]) await writePrompt(app, s.id, 'Rain falls.');
    return [a, b, c] as const;
  }
  const view = async (s: Shot) =>
    ShotRender.parse((await inject('GET', `/shots/${s.id}/render`)).json());
  const sendRun = (s: Shot) => inject('POST', `/shots/${s.id}/submit-run`);

  it('renders each shot onto the new take of the one before, and puts them in the cut', async () => {
    const [a, b, c] = await run();
    expect((await view(b)).run).toEqual(['S1-C1', 'S1-C2', 'S1-C3']);
    const r = await sendRun(b);
    expect(r.statusCode, r.body).toBe(202);
    const sent = z.array(Job).parse(r.json());
    expect(sent.map((j) => j.shot_id)).toEqual([a.id, b.id, c.id]);
    expect(sent[2]).toMatchObject({
      waiting_reason: 'Waiting for S1-C2, which it is made from.',
      joins: { after: { job_id: sent[1]!.id, shot_id: b.id } },
    });
    const waiting = await view(b);
    expect(waiting.run).toBeNull();
    expect(waiting.before!.note).toContain('S1-C2 is waiting for the new take of S1-C1.');
    expect(waiting.plan.starts).toBe('On the last 22 frames of S1-C1, the take being made');
    expect(codeOf(await sendRun(b))).toBe('NOTHING_TO_RENDER');

    await app.dispatcher.tick();
    await app.dispatcher.idle();
    expect(pod.prompts).toHaveLength(1);
    for (const j of sent) expect((await settle(j.id)).status).toBe('succeeded');
    expect(pod.prompts).toHaveLength(3);
    const starts = pod.prompts.map((p) => p.graph.studio_hold?.inputs.start_take);
    expect(starts[0]).toBeUndefined();
    expect(new Set(starts).size).toBe(3);
    const all = await shots();
    expect(all.map((s) => s.cut_job_id)).toEqual(sent.map((j) => j.id));
    expect(all.map((s) => s.join?.state)).toEqual([undefined, 'joined', 'joined']);
  });

  it('sends only what needs a render, and leaves a take you chose in the cut', async () => {
    const [a, b, c] = await run();
    const first = await render(a);
    await render(b);
    await render(c);
    expect((await view(a)).run).toBeNull();
    // Another take of the first shot: the two after it no longer fit.
    const second = await render(a);
    expect(second.job.id).not.toBe(first.job.id);
    const was = (await shots())[1]!.cut_job_id;
    const sent = z.array(Job).parse((await sendRun(a)).json());
    expect(sent.map((j) => j.shot_id)).toEqual([b.id, c.id]);
    for (const j of sent) await settle(j.id);
    expect((await shots())[1]!.cut_job_id).toBe(was);
    expect((await view(b)).before!.fits).toMatchObject({ job_id: sent[0]!.id });
  });

  it('queues one shot behind a take that is still coming', async () => {
    const [a, b] = await run();
    const first = await submit(a);
    expect((await view(b)).before).toMatchObject({ coming: true, state: 'waiting' });
    const next = await submit(b);
    expect(next.statusCode, next.body).toBe(202);
    await settle(first.json().id);
    expect((await settle(next.json().id)).joins!.after!.job_id).toBe(first.json().id);
  });

  it('waits for the new take when one that was lost with its pod is rendered again', async () => {
    const [a, b, c] = await run();
    const sent = z.array(Job).parse((await sendRun(a)).json());
    app.dispatcher['db'].update(jobs).set({ status: 'lost' }).where(eq(jobs.id, sent[0]!.id)).run();
    const again = await submit(a);
    expect(again.statusCode, again.body).toBe(202);
    const states = async () =>
      Promise.all(
        sent.map(async (j) => Job.parse((await inject('GET', `/jobs/${j.id}`)).json()).status),
      );
    expect(await states()).toEqual(['canceled', 'queued', 'queued']);
    await settle(again.json().id);
    expect((await settle(sent[1]!.id)).joins!.after!.job_id).toBe(again.json().id);
    expect((await settle(sent[2]!.id)).status).toBe('succeeded');
    expect((await shots()).slice(1).map((s) => [s.id, s.join?.state])).toEqual([
      [b.id, 'joined'],
      [c.id, 'joined'],
    ]);
  });

  it('stops the shots after one that failed or was canceled, and says why', async () => {
    const [a, , c] = await run();
    pod.failNext = true;
    const failed = z.array(Job).parse((await sendRun(a)).json());
    await settle(failed[0]!.id);
    const last = Job.parse((await inject('GET', `/jobs/${failed[2]!.id}`)).json());
    expect(last).toMatchObject({ status: 'failed' });
    expect(last.error).toContain('It is made from the take of S1-C2, and that render failed.');
    // Only the render that went wrong is a problem to look at.
    const { items } = (await inject('GET', '/problems')).json() as { items: { job_id: string }[] };
    expect(items.map((p) => p.job_id)).toEqual([failed[0]!.id]);

    const again = z.array(Job).parse((await sendRun(c)).json());
    await inject('POST', `/jobs/${again[1]!.id}/cancel`);
    const states = await Promise.all(
      again.map(async (j) => Job.parse((await inject('GET', `/jobs/${j.id}`)).json()).status),
    );
    expect(states.slice(1)).toEqual(['canceled', 'canceled']);
    expect((await settle(again[0]!.id)).status).toBe('succeeded');
  });

  it('sends nothing when one of them can’t render', async () => {
    const [a, , c] = await run();
    await inject('PATCH', `/shots/${c.id}`, {
      expected_revision: (await shots())[2]!.revision,
      prompt_sections: { action: '' },
    });
    const r = await sendRun(a);
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain('S1-C3 can’t render yet, so nothing was sent.');
    expect((await inject('GET', '/jobs')).json()).toEqual([]);
  });

  it('stages a joined run in one batch, whichever way it is joined', async () => {
    const [a, b, c] = await run();
    await join(b, { start: false });
    await join(a, { end: true });
    await writePrompt(app, a.id, 'Rain falls, then stops.');
    const staged = StageResult.parse(
      (await inject('POST', `/projects/${pid}/batch/stage`, {})).json(),
    );
    expect(staged.skipped).toEqual([]);
    expect(staged.batch.jobs.map((j) => j.shot_id)).toEqual([b.id, a.id, c.id]);
    await inject('POST', `/projects/${pid}/batch/send`);
    for (const j of staged.batch.jobs) expect((await settle(j.id)).status).toBe('succeeded');
    expect((await shots()).map((s) => s.join?.state)).toEqual([undefined, 'joined', 'joined']);
  });

  it('holds the look of the first take once it is there', async () => {
    const [a, , c] = await run();
    pod.classes.push(...EXTRA_NODES);
    await join(c, { hold_look: true });
    const sent = z.array(Job).parse((await sendRun(a)).json());
    for (const j of sent) await settle(j.id);
    const last = Job.parse((await inject('GET', `/jobs/${sent[2]!.id}`)).json());
    expect(last.joins!.look!.job_id).toBe(sent[0]!.id);
  });
});

describe('part of a take made again', () => {
  const part = (id: string, body: object) => inject('POST', `/jobs/${id}/redo-part`, body);

  it('holds the whole take and opens only the frames asked for', async () => {
    const [a] = (await studio()) as [Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    const { job } = await render(a);
    await inject('PUT', `/jobs/${job.id}/trim`, { trim_start_s: 0, trim_end_s: 0 });
    const r = await part(job.id, { first: 48, last: 71, prompt: 'Rain falls harder.' });
    expect(r.statusCode, r.body).toBe(202);
    // The pod has an older copy of the nodes.
    expect((await settle(r.json().id)).waiting_reason).toContain('too old');
    pod.classes.push(PART_CLASS);
    const again = await settle(r.json().id);
    expect(again).toMatchObject({
      ...{ status: 'succeeded', prompt: 'Rain falls harder.', frames: 124, has_data: true },
      part: { job_id: job.id, first: 48, last: 71 },
    });
    expect(again.seed).not.toBe(job.seed);
    const { graph } = pod.prompts.at(-1)!;
    const { take, ...rest } = graph.studio_part!.inputs;
    expect(rest).toEqual({ latent: ['4', 1], first: 48, last: 71 });
    expect(pod.uploads).toContain(take);
    expect(graph['5']!.inputs.latent_image).toEqual(['studio_part', 0]);
    expect(graph.studio_hold).toBeUndefined();
    const d = JobDetails.parse((await inject('GET', `/jobs/${again.id}/details`)).json());
    expect(d.takes).toEqual([{ end: 'part', pod_filename: take }]);

    // Made again from the Queue, it is still only that part.
    const redone = Job.parse((await inject('POST', `/jobs/${again.id}/redo`, {})).json());
    expect(redone.part).toEqual(again.part);
  });

  it('keeps the frames a joined take shares, and stays joined', async () => {
    const [a, b] = (await studio()) as [Shot, Shot];
    pod.classes.push(PART_CLASS);
    await join(b, { start: true });
    for (const s of [a, b]) await writePrompt(app, s.id, 'Rain falls.');
    const first = await render(a);
    const { job } = await render(b);
    const bad = await part(job.id, { first: 10, last: 40 });
    expect(codeOf(bad)).toBe('BAD_PART');
    expect(bad.body).toContain('between 0.9 and 5.9 seconds');
    expect(codeOf(await part(first.job.id, { first: 0, last: 123 }))).toBe('BAD_PART');
    const again = await settle((await part(job.id, { first: 22, last: 60 })).json().id);
    expect(pod.prompts.at(-1)!.graph.studio_hold).toBeUndefined();
    expect(again.joins!.after!.job_id).toBe(first.job.id);
    await inject('PUT', `/shots/${b.id}/cut`, { job_id: again.id });
    expect((await shots())[1]!.join!.state).toBe('joined');
  });

  it('reads the video of a take that saved no data', async () => {
    const [a] = (await studio({ nodes: false })) as [Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    const { job } = await render(a);
    pod.classes.push(...STUDIO_NODES, ...EXTRA_NODES, PART_CLASS);
    await settle((await part(job.id, { first: 30, last: 40 })).json().id);
    const { graph } = pod.prompts.at(-1)!;
    expect(graph.studio_part!.inputs.take_latent).toEqual(['studio_read_part', 0]);
    expect(graph.studio_read_part!.inputs).toMatchObject({ start: 0, frames: 362 });
  });
});

describe('faster H3 shots', () => {
  const SPARSE = { selection: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'spark-attn' }] }] };
  const graph = {
    ...H3_GRAPH,
    '9': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_int8.safetensors' } },
  };
  const MT = 'minimax_h3_mt_video_vae_int8_convrot.safetensors';
  const files = (...names: string[]) => ({
    vae_name: ['COMBO', { options: ['minimax_h3_video_vae_int8.safetensors', ...names] }],
  });
  const check = async () => {
    const [p] = (await inject('GET', '/pods')).json();
    await inject('POST', `/pods/${p.id}/check`, {});
  };

  it('uses less attention where the pod can, unless it is switched off', async () => {
    const [a] = (await studio()) as [Shot];
    await writePrompt(app, a.id, 'Rain falls.');
    const plain = await render(a);
    expect(plain.graph.studio_sparse).toBeUndefined();
    expect(plain.job.fast).toBe(false);

    pod.classes.push('BlockSparseAttention');
    // An older ComfyUI has the node without this method.
    await check();
    expect((await render(a)).graph.studio_sparse).toBeUndefined();
    pod.nodeInputs.BlockSparseAttention = SPARSE;
    await check();
    const fast = await render(a);
    expect(fast.job.fast).toBe(true);
    expect(fast.graph.studio_sparse!.inputs).toMatchObject({
      ...{ model: ['1', 0], selection: 'spark-attn', 'selection.keep_percent': 20 },
    });
    expect(fast.graph['5']!.inputs.model).toEqual(['studio_sparse', 0]);
    expect((await render(a, { fast: false })).job.fast).toBe(false);
    await inject('PUT', '/settings/system', { fast_shots: false });
    expect((await render(a)).job.fast).toBe(false);
    expect((await render(a, { fast: true })).job.fast).toBe(true);
  });

  it('goes to the guider and the scheduler, after any LoRA', () => {
    const g = {
      '1': { class_type: 'UNETLoader', inputs: {} },
      '2': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0] } },
      '3': { class_type: 'BasicGuider', inputs: { model: ['2', 0] } },
      '4': { class_type: 'BasicScheduler', inputs: { model: ['2', 0], steps: 20 } },
      '5': { class_type: 'MiniMaxH3ReferenceToVideo', inputs: {} },
      '6': {
        class_type: 'SamplerCustomAdvanced',
        inputs: { guider: ['3', 0], sigmas: ['4', 0], latent_image: ['5', 1] },
      },
    };
    const out = wireSpeed(g as never, { sparse: true });
    expect(out['3']!.inputs.model).toEqual(['studio_sparse', 0]);
    expect(out['4']!.inputs.model).toEqual(['studio_sparse', 0]);
    expect(out['2']!.inputs.model).toEqual(['1', 0]);
    expect(out.studio_sparse!.inputs.model).toEqual(['2', 0]);
    expect(g['3'].inputs.model).toEqual(['2', 0]);
  });

  it('draws with the retrained VAE when the pod has it, but never changes VAE in a joined run', async () => {
    const [a, b] = (await studio({ graph })) as [Shot, Shot];
    pod.classes.push('VAELoader');
    pod.nodeInputs.VAELoader = files();
    await join(b, { start: true });
    for (const s of [a, b]) await writePrompt(app, s.id, 'Rain falls.');
    const vae = (r: { graph: FakeComfy['prompts'][number]['graph'] }) =>
      r.graph['9']!.inputs.vae_name;
    expect(vae(await render(a))).toBe('minimax_h3_video_vae_int8.safetensors');
    pod.nodeInputs.VAELoader = files(MT);
    await check();
    expect(vae(await render(b))).toBe('minimax_h3_video_vae_int8.safetensors');
    expect(vae(await render(a))).toBe(MT);
    expect(vae(await render(b))).toBe(MT);
  });
});

describe('joined takes in the film', () => {
  let s: Awaited<ReturnType<typeof filmApp>>;
  let clip: Buffer;
  beforeAll(async () => {
    clip = await makeClip({ frames: 107 });
  });
  const film = async () =>
    Film.parse((await s.inject('GET', `/projects/${s.project.id}/film`)).json()).shots;
  /** Marks a take as made onto others, as a render would. */
  const onto = (id: string, joins: object) =>
    s.db
      .update(jobs)
      .set({ inputs: { pictures: [], audios: [], joins } as never })
      .where(eq(jobs.id, id))
      .run();
  const file = { sha256: 'x', mime: 'application/octet-stream', filename: 'x' };

  it('cuts one copy of the shared frames, on whichever side was rendered second', async () => {
    s = await filmApp(['One', 'Two', 'Three'], 5);
    app = s.app;
    const [a, b, c] = [await s.take(0, clip), await s.take(1, clip), await s.take(2, clip)];
    await s.inject('PUT', `/jobs/${b}/trim`, { trim_start_s: 0.5, trim_end_s: 0 });
    onto(b, {
      after: { job_id: a, shot_id: s.shots[0]!.id, file, drop: 17, sound: 17 },
      before: { job_id: c, shot_id: s.shots[2]!.id, file, skip: 0 },
    });
    const f = await film();
    const frames = f.map((x) => Math.round(x.length_s * 24));
    expect(frames).toEqual([90, 107 - 44, 107]);
    expect(f.map((x) => [x.clip!.join_start, x.clip!.join_end])).toEqual([
      [null, 'joined'],
      ['joined', 'joined'],
      ['joined', null],
    ]);
    // Frames 68 and 85 fall a third of a sound step after and before the nearest one.
    expect(f.map((x) => Math.round(x.clip!.sound_shift_s * 1e5))).toEqual([0, 833, -833]);
    expect(f[1]!.clip!.own_trim).toEqual({ trim_start_s: 0.5, trim_end_s: 0 });

    // Another take of the first shot no longer fits, and gets its own ending back.
    await s.take(0, clip);
    const g = await film();
    expect(Math.round(g[0]!.length_s * 24)).toBe(107);
    expect(g[1]!.clip).toMatchObject({ join_start: 'stale', trim_start_s: 22 / 24 });
  });

  it('shows the prompt writer the frames it has to match', async () => {
    s = await filmApp(['One', 'Two'], 5);
    app = s.app;
    const a = await s.take(0, clip);
    s.db.update(jobs).set({ takeData: file }).where(eq(jobs.id, a)).run();
    await s.inject('PUT', `/shots/${s.shots[0]!.id}/cut`, { job_id: a });
    const two = (
      await s.inject('PUT', `/shots/${s.shots[1]!.id}/join`, { start: true })
    ).json() as Shot;
    const brief = (await joinBrief(s.db, two))!;
    expect(brief.pictures).toHaveLength(2);
    expect(brief.text).toContain('It carries on from S1-C1, One: One happens.');
    expect(brief.text).toContain('5.9 seconds long');
    expect(brief.text).toContain('at most 15 words');
    expect(await joinBrief(s.db, { ...two, join: null })).toBeUndefined();
  });

  it('tells the prompt writer what is on the other side of a cut', async () => {
    s = await filmApp(['One', 'Two', 'Three'], 5);
    app = s.app;
    const at = (i: number) => getShot(s.db, s.shots[i]!.id);
    await s.inject('PATCH', `/shots/${at(0).id}`, {
      expected_revision: at(0).revision,
      prompt_sections: { description: '[Shot 1] <Subject 7> holds the bag in his left hand.' },
    });
    const brief = cutBrief(s.db, at(1))!;
    expect(brief).toContain('Just before the cut into S1-C2: S1-C1, One: One happens.');
    // Its tags mean nothing in this shot.
    expect(brief).toContain('the subject holds the bag in his left hand.');
    expect(brief).toContain('Just after the cut out of S1-C2: S1-C3, Three');
    expect(cutBrief(s.db, at(0))).not.toContain('Just before');

    // A shot in one take with this one is told apart, with its frames.
    await s.inject('PUT', `/shots/${at(1).id}/join`, { start: true });
    expect(cutBrief(s.db, at(1))).not.toContain('S1-C1, One');
    expect(cutBrief(s.db, at(1))).toContain('S1-C3, Three');

    // The shot carried on from isn't cut, and its last frames are made again.
    const first = cutBrief(s.db, at(0))!;
    expect(first).toContain('S1-C2 carries on from the end of S1-C1 in one take');
    expect(first).toContain('last 0.7 seconds');
    expect(first).not.toContain('The film cuts');

    // A shot that ends on this one's start is in the same take, not across a cut.
    await s.inject('PUT', `/shots/${at(1).id}/join`, { start: false });
    await s.inject('PUT', `/shots/${at(0).id}/join`, { end: true });
    const later = cutBrief(s.db, at(1))!;
    expect(later).toContain('S1-C1 runs into the start of S1-C2 in one take');
    expect(later).not.toContain('Just before the cut');

    const words = { summary: '', retention: '', description: '', soundscape: '', music: '' };
    const fake = fakeLlm(() => ({ content: [{ type: 'text', text: JSON.stringify(words) }] }));
    const call = { db: s.db, llm: () => fake.client, settings: getLlmSettings(s.db) };
    await writePromptSections({ db: s.db, projectId: s.project.id, call }, at(2), '');
    expect(JSON.stringify(fake.requests[0]!.messages)).toContain('S1-C2, Two');
  });

  it('rewrites a prompt made for a cut instead of keeping its opening view', async () => {
    s = await filmApp(['One', 'Two'], 5);
    app = s.app;
    const id = s.shots[1]!.id;
    const words = {
      ...{ summary: 'A wide view.', retention: 'None.', soundscape: 'Rain.', music: 'N/A' },
      description: '[Shot 1] A wide shot of the brick arch.',
    };
    const fake = fakeLlm(() => ({ content: [{ type: 'text', text: JSON.stringify(words) }] }));
    const save = async () =>
      s.inject('PATCH', `/shots/${id}`, {
        ...{ expected_revision: getShot(s.db, id).revision, prompt_sections: words },
      });
    const asked = async () => {
      const from = fake.requests.length;
      const call = { db: s.db, llm: () => fake.client, settings: getLlmSettings(s.db) };
      const env = { db: s.db, projectId: s.project.id, call };
      await writePromptSections(env, getShot(s.db, id), 'Take the place picture off.');
      return JSON.stringify(fake.requests[from]!.messages);
    };
    await save();
    expect(await asked()).toContain('Keep every other part word for word.');

    await s.inject('PUT', `/shots/${id}/join`, { start: true });
    const first = await asked();
    expect(first).toContain('written before this shot joined another');
    expect(first).not.toContain('word for word');
    expect(first).toContain('Take the place picture off.');

    // Once it has been written for the join, a change keeps the rest again.
    await save();
    expect(await asked()).toContain('unless it breaks the rules below');
  });
});
