import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PatchShotBody, ProjectDetail, type Shot } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { planShot, preflight } from '../src/store/jobs.js';
import { systemPrompt } from '../src/store/prompts.js';
import { shotDtos } from '../src/store/shots.js';
import { SAMPLE_GRAPH } from './fake-comfy.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const COMBAT = {
  ...SAMPLE_GRAPH,
  90: { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'H3_Combat_V2.safetensors' } },
};

const view = 'The runner drives hard to the right and the hunter snaps at both heels. ';
const written = {
  summary: '[reference generation] In four fast cuts, a runner is caught.',
  retention: '',
  description: `A photoreal fight at raw real-time speed. [Shot 1] ${view.repeat(2)}The camera shakes strongly. [Shot 2] At 00:01.200, the camera cuts to a close-up. ${view.repeat(2)}[Shot 3] At 00:02.500, the camera cuts to a medium shot. ${view.repeat(2)}[Shot 4] At 00:03.700, the camera cuts to a low shot. ${view.repeat(2)}`,
  soundscape: 'Splashes.',
  music: 'N/A',
};

async function studio() {
  const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  const db = openDb(path.join(data, 'studio.db'));
  const fake = fakeLlm(() => ({ content: [{ type: 'text', text: JSON.stringify(written) }] }));
  app = await makeApp({ DATA_DIR: data }, { db, llm: () => fake.client });
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app!.inject({
      method: method as 'GET',
      url: `/api${url}`,
      payload: payload as object,
    });
    expect(r.statusCode, r.body).toBeLessThan(300);
    return r.body ? r.json() : undefined;
  };
  const project = async (body: object = {}) =>
    ProjectDetail.parse(await call('POST', '/projects', { name: 'Night', ...body })).project;
  const add = async (pid: string, shot: object = {}, more: object = {}) =>
    (
      await call('POST', `/projects/${pid}/shots`, {
        request_id: Math.random().toString(),
        shots: [{ title: 'The clash', description: 'They collide.', duration_s: 5, ...shot }],
        ...more,
      })
    ).shots[0] as Shot;
  const patch = (s: Shot, body: Partial<PatchShotBody>) =>
    call('PATCH', `/shots/${s.id}`, { expected_revision: s.revision, ...body });
  const upload = (name: string, graph: object, purpose = 'shot_video') =>
    call('POST', '/workflows', { name, purpose, graph });
  return { db, fake, call, project, add, patch, upload };
}

it('starts a new project with clips that have cuts inside, unless told otherwise', async () => {
  const s = await studio();
  const cuts = await s.project();
  expect(cuts.pattern).toBe('cuts');
  const first = await s.add(cuts.id);
  expect(first.style).toBe('cuts');
  // One that carries a take on has no cut of its own.
  expect((await s.add(cuts.id, {}, { after_shot_id: first.id, one_take: true })).style).toBe(
    'take',
  );
  expect((await s.add(cuts.id, { style: 'action' })).style).toBe('action');

  const takes = await s.project({ pattern: 'takes' });
  expect((await s.add(takes.id)).style).toBe('take');
  const told = (id: string) => systemPrompt(s.db, 'director', { projectId: id }).text;
  expect(told(cuts.id)).toContain('Break the story into clips');
  expect(told(cuts.id)).not.toContain('{{');
  expect(told(takes.id)).toContain('Break the story into shots of 4 to 15 seconds');
});

it('sends action shots to the action workflow, without the faster attention', async () => {
  const s = await studio();
  const usual = await s.upload('H3', SAMPLE_GRAPH);
  const fight = await s.upload('Fight', COMBAT);
  await s.call('PUT', '/workflow-defaults', { purpose: 'shot_video', workflow_id: usual.id });
  const { id } = await s.project();
  const calm = await s.add(id);
  const clash = await s.add(id, { style: 'action' });
  expect(preflight(s.db, clash.id).problems.map((p) => p.code)).toContain('NO_ACTION_WORKFLOW');

  await s.call('PUT', '/workflow-defaults', { purpose: 'shot_action', workflow_id: fight.id });
  expect(planShot(s.db, clash.id, {})).toMatchObject({ workflow: { id: fight.id }, fast: false });
  expect(planShot(s.db, clash.id, { fast: true }).fast).toBe(true);
  expect(planShot(s.db, calm.id, {})).toMatchObject({ workflow: { id: usual.id }, fast: true });
});

it('writes an action clip with timed cuts and the word its LoRA listens for', async () => {
  const s = await studio();
  const fight = await s.upload('Fight', COMBAT);
  await s.call('PUT', '/workflow-defaults', { purpose: 'shot_action', workflow_id: fight.id });
  const { id } = await s.project();
  const write = (shot: Shot) => s.call('POST', `/shots/${shot.id}/write-prompt`, { notes: '' });

  const clash = await s.add(id, { style: 'action' });
  const out = await write(clash);
  expect(out.prompt_sections.description).toMatch(/^prfight2\. A photoreal/);
  expect([...out.problems, ...out.warnings].map((w: { code: string }) => w.code)).toEqual([]);
  expect(out.rewritten).toBe(false);
  const ask = JSON.stringify(s.fake.requests.at(-1)!.messages[0]);
  expect(ask).toContain('Write about 4 views');

  // The same words in one take are a montage nobody asked for.
  const calm = await s.add(id, { style: 'take' });
  const one = await write(calm);
  expect(one.prompt_sections.description).toMatch(/^A photoreal/);
  expect(one.warnings.map((w: { code: string }) => w.code)).toContain('MULTI_SHOT');
  expect(JSON.stringify(s.fake.requests.at(-1)!.messages[0])).not.toContain('timed hard cuts');
});

it('lets the style of a shot change', async () => {
  const s = await studio();
  const { id } = await s.project();
  const shot = await s.add(id);
  await s.patch(shot, { style: 'action' });
  expect(shotDtos(s.db, id)[0]!.style).toBe('action');
});
