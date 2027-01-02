import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  ImportResult,
  Job,
  Pod,
  ProjectDetail,
  Shot,
  WorkflowDetail,
  WorkflowFamily,
} from '@studio/shared';
import { makeApp, multipart, png, writePrompt } from './helpers.js';
import { CLIP, SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';

let app: FastifyInstance;
let pod: FakeComfy | undefined;
let builtinDir: string;

beforeEach(async () => {
  builtinDir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  process.env.TEST_POD_PASSWORD = 'sesame';
});
afterEach(async () => {
  await app?.close();
  await pod?.close();
  pod = undefined;
  delete process.env.TEST_POD_PASSWORD;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function withBuiltin() {
  await writeFile(
    path.join(builtinDir, 'text-to-video.json'),
    JSON.stringify({ name: 'Text to video', purpose: 'shot_video', graph: SAMPLE_GRAPH }),
  );
  app = await makeApp({ BUILTIN_WORKFLOWS_DIR: builtinDir });
  const fams = (await inject('GET', '/api/workflows'))
    .json()
    .map((f: unknown) => WorkflowFamily.parse(f));
  return fams[0]!;
}

async function addPod(password = 'sesame') {
  pod = await startFakeComfy({ password });
  const res = await inject('POST', '/api/pods', {
    name: 'H100 #1',
    url: pod.url + '/',
    username: 'studio',
    password_env: 'TEST_POD_PASSWORD',
    hourly_rate: 3.6,
  });
  expect(res.statusCode).toBe(201);
  return Pod.parse(res.json());
}

async function shotWithPicture() {
  const d = ProjectDetail.parse(
    (await inject('POST', '/api/projects', { name: 'Countdown', frame_shape: '2.39:1' })).json(),
  );
  const imp = await app.inject({
    method: 'POST',
    url: '/api/library/import',
    ...multipart(
      { kind: 'character', name: 'Kai', project_id: d.project.id },
      { name: 'kai.png', type: 'image/png', data: png(1) },
    ),
  });
  const kai = ImportResult.parse(imp.json()).asset;
  const shot = Shot.parse(
    (
      await inject('POST', `/api/projects/${d.project.id}/shots`, {
        request_id: 'r1',
        shots: [
          {
            part: 'Sewer',
            title: 'Kai runs',
            description: 'Kai runs through the tunnel.',
            duration_s: 5,
          },
        ],
      })
    ).json().shots[0],
  );
  await inject('PUT', `/api/shots/${shot.id}/materials`, {
    expected_revision: 1,
    refs: [{ asset_id: kai.id, role: 'picture' }],
  });
  await writePrompt(app, shot.id, '<Subject 1> runs through the tunnel.');
  return { project: d.project, shot };
}

/** Runs the dispatcher until the job settles. */
async function settle(jobId: string, rounds = 10): Promise<Job> {
  for (let i = 0; i < rounds; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
    const j = Job.parse((await inject('GET', `/api/jobs/${jobId}`)).json());
    if (['succeeded', 'failed', 'canceled'].includes(j.status)) return j;
  }
  return Job.parse((await inject('GET', `/api/jobs/${jobId}`)).json());
}

describe('workflows', () => {
  it('loads built-ins read-only, sets the first as default, and duplicates into custom', async () => {
    const fam = await withBuiltin();
    expect(fam).toMatchObject({ source: 'builtin', purpose: 'shot_video', name: 'Text to video' });
    expect(fam.latest.mapping_problems).toEqual([]);
    expect(fam.latest.mapping).toMatchObject({
      prompt: [{ node_id: '2', input: 'text' }],
      size: [{ node_id: '4' }],
      frames: [{ node_id: '4', input: 'length' }],
      seed: [{ node_id: '5', input: 'seed' }],
      pictures: [{ node_id: '6', input: 'image' }],
      output_node_id: '8',
    });
    expect((await inject('GET', '/api/workflow-defaults')).json().shot_video).toBe(fam.latest.id);

    const ro = await inject('PUT', `/api/workflows/${fam.latest.id}/mapping`, fam.latest.mapping);
    expect(ro.statusCode).toBe(409);
    expect(ro.json().detail.code).toBe('BUILTIN_READ_ONLY');

    const dup = WorkflowDetail.parse(
      (await inject('POST', `/api/workflows/${fam.latest.id}/duplicate`, {})).json(),
    );
    expect(dup).toMatchObject({
      source: 'custom',
      version: 1,
      from_family: fam.family,
      name: 'Text to video copy',
    });
    const m = { ...dup.mapping, fps: 16, frame_multiple: 4, frame_offset: 1 };
    const put = await inject('PUT', `/api/workflows/${dup.id}/mapping`, m);
    expect(put.statusCode).toBe(200);
    expect(WorkflowDetail.parse(put.json()).mapping.fps).toBe(16);

    // A new version keeps the mapping when it still fits.
    const v2 = WorkflowDetail.parse(
      (
        await inject('POST', '/api/workflows', {
          name: 'Text to video copy',
          purpose: 'shot_video',
          graph: SAMPLE_GRAPH,
          family: dup.family,
        })
      ).json(),
    );
    expect(v2).toMatchObject({ version: 2, family: dup.family, live: false, tested: false });
    await inject('PUT', '/api/workflow-defaults', { purpose: 'shot_video', workflow_id: dup.id });
    const used = WorkflowDetail.parse((await inject('POST', `/api/workflows/${v2.id}/use`)).json());
    expect(used.live).toBe(true);
    expect((await inject('GET', '/api/workflow-defaults')).json().shot_video).toBe(v2.id);
    expect(v2.mapping.frame_multiple).toBe(4);

    // Restarting with the same files adds nothing.
    await app.close();
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: builtinDir });
    const again = (await inject('GET', '/api/workflows?source=builtin')).json();
    expect(again).toHaveLength(1);
  });

  it('rejects UI save files and default purpose mismatches', async () => {
    app = await makeApp();
    const ui = await inject('POST', '/api/workflows', {
      name: 'x',
      purpose: 'character',
      graph: { nodes: [], links: [] },
    });
    expect(ui.statusCode).toBe(422);
    expect(ui.json().detail[0].msg).toMatch(/Export \(API\)/);

    const img = WorkflowDetail.parse(
      (
        await inject('POST', '/api/workflows', {
          name: 'Look',
          purpose: 'character',
          graph: SAMPLE_GRAPH,
        })
      ).json(),
    );
    expect(img.kind).toBe('image');
    const bad = await inject('PUT', '/api/workflow-defaults', {
      purpose: 'shot_video',
      workflow_id: img.id,
    });
    expect(bad.json().detail.code).toBe('PURPOSE_MISMATCH');
    const ok = await inject('PUT', '/api/workflow-defaults', {
      purpose: 'character',
      workflow_id: img.id,
    });
    expect(ok.json().character).toBe(img.id);
    expect((await inject('DELETE', `/api/workflows/${img.id}`)).json().detail.code).toBe(
      'WORKFLOW_IS_DEFAULT',
    );
    await inject('PUT', '/api/workflow-defaults', { purpose: 'character', workflow_id: null });
    expect((await inject('DELETE', `/api/workflows/${img.id}`)).statusCode).toBe(204);
  });
});

describe('pods', () => {
  it('stores the password variable name only, and checks nodes and models', async () => {
    const fam = await withBuiltin();
    const p = await addPod();
    expect(JSON.stringify(p)).not.toContain('sesame');
    expect(p).toMatchObject({
      password_env: 'TEST_POD_PASSWORD',
      password_set: true,
      url: pod!.url,
    });

    pod!.classes = pod!.classes.filter((c) => c !== 'StartFrameEncode');
    pod!.models = ['other.safetensors'];
    const checked = Pod.parse((await inject('POST', `/api/pods/${p.id}/check`, {})).json());
    expect(checked.state).toBe('ready');
    expect(checked.gpu).toBe('NVIDIA H100 80GB HBM3');
    expect(checked.checks).toEqual([
      {
        workflow_id: fam.latest.id,
        name: 'Text to video v1',
        missing_nodes: ['StartFrameEncode'],
        missing_models: ['model.safetensors'],
        studio_nodes: false,
        studio_extras: false,
        studio_redo: false,
        sparse_attention: false,
        mt_vae: null,
        speed_lora: null,
        upscaler: null,
        upscale_lacks: 'comfyui',
        flashvsr: false,
        in_use: true,
      },
    ]);
    const health = (await inject('GET', '/api/health')).json();
    expect(health.pods).toEqual({ total: 1, working: 1 });
  });

  it('reports a wrong or missing password', async () => {
    app = await makeApp();
    const p = await addPod('different');
    const res = Pod.parse((await inject('POST', `/api/pods/${p.id}/check`, {})).json());
    expect(res.state).toBe('auth_failed');
    const patched = await inject('PATCH', `/api/pods/${p.id}`, {
      password_env: 'NOT_SET_ANYWHERE',
    });
    expect(patched.statusCode).toBe(200);
    const res2 = Pod.parse((await inject('POST', `/api/pods/${p.id}/check`, {})).json());
    expect(res2).toMatchObject({ state: 'no_password', password_set: false });
    expect(res2.last_error).toMatch(/NOT_SET_ANYWHERE is not set/);
  });
});

describe('shot renders', () => {
  it('runs a shot on the pod and saves the clip locally', async () => {
    const fam = await withBuiltin();
    const { shot } = await shotWithPicture();

    // Preview shows what would be sent.
    const prev = (
      await inject('GET', `/api/workflows/${fam.latest.id}/preview?shot_id=${shot.id}`)
    ).json();
    expect(prev.inputs).toMatchObject({
      width: 1536,
      height: 640,
      frames: 120,
      prompt: '<Subject 1> runs through the tunnel.',
    });

    await addPod();
    const sub = await inject('POST', `/api/shots/${shot.id}/submit`, { seed: 42 });
    expect(sub.statusCode).toBe(202);
    const queued = Job.parse(sub.json());
    expect(queued).toMatchObject({ status: 'queued', shot_code: 'S1-C1', seed: 42 });
    // Submitting kicks the dispatcher at once, so the shot may already be running.
    expect(['queued', 'running']).toContain(
      Shot.parse((await inject('GET', `/api/shots/${shot.id}`)).json()).status,
    );

    const done = await settle(queued.id);
    expect(done.status).toBe('succeeded');
    expect(done.pod_name).toBe('H100 #1');
    expect(done.gpu_seconds).not.toBeNull();
    expect(done.cost).not.toBeNull();

    // The graph sent to the pod has the studio's values.
    const sent = pod!.prompts[0]!.graph;
    expect(sent['2']!.inputs.text).toBe('<Subject 1> runs through the tunnel.');
    expect(sent['4']!.inputs).toMatchObject({ width: 1536, height: 640, length: 120 });
    expect(sent['5']!.inputs.seed).toBe(42);
    expect(pod!.uploads).toHaveLength(1);
    expect(sent['6']!.inputs.image).toBe(pod!.uploads[0]!.replace(/^\//, ''));

    const file = await inject('GET', done.outputs[0]!.url);
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(CLIP)).toBe(true);
    expect(file.headers['content-type']).toBe('video/mp4');

    expect(Shot.parse((await inject('GET', `/api/shots/${shot.id}`)).json()).status).toBe(
      'succeeded',
    );
    const takes = (await inject('GET', `/api/shots/${shot.id}/takes`)).json();
    expect(takes.map((t: Job) => t.id)).toEqual([done.id]);
  });

  it('removes unused picture slots and reports pod errors', async () => {
    await withBuiltin();
    const { shot } = await shotWithPicture();
    await inject('PUT', `/api/shots/${shot.id}/materials`, { expected_revision: 3, refs: [] });
    await writePrompt(app, shot.id, 'A boy runs through the tunnel.');
    await addPod();
    pod!.failNext = true;
    const job = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    const done = await settle(job.id);
    expect(done).toMatchObject({ status: 'failed', error: 'KSampler 5: CUDA out of memory' });
    const sent = pod!.prompts[0]!.graph;
    expect(sent['6']).toBeUndefined();
    expect(sent['7']!.inputs.image).toBeUndefined();
    expect(Shot.parse((await inject('GET', `/api/shots/${shot.id}`)).json()).status).toBe('failed');
  });

  it('waits in the queue without a pod, and cancels', async () => {
    await withBuiltin();
    const { shot } = await shotWithPicture();
    const job = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    await app.dispatcher.tick();
    expect(Job.parse((await inject('GET', `/api/jobs/${job.id}`)).json()).status).toBe('queued');
    const c = await inject('POST', `/api/jobs/${job.id}/cancel`);
    expect(Job.parse(c.json()).status).toBe('canceled');
    expect((await inject('POST', `/api/jobs/${job.id}/cancel`)).statusCode).toBe(409);
    expect(Shot.parse((await inject('GET', `/api/shots/${shot.id}`)).json()).status).toBe(
      'approved',
    );
  });

  it('cancels a running job on the pod', async () => {
    await withBuiltin();
    const { shot } = await shotWithPicture();
    await addPod();
    pod!.pollsToFinish = 100;
    const job = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    await app.dispatcher.tick();
    await app.dispatcher.idle();
    expect(Job.parse((await inject('GET', `/api/jobs/${job.id}`)).json()).status).toBe('running');
    await inject('POST', `/api/jobs/${job.id}/cancel`);
    expect(pod!.interrupted).toBe(1);
  });

  it('requeues when the pod is unreachable', async () => {
    await withBuiltin();
    const { shot } = await shotWithPicture();
    const p = await addPod();
    await pod!.close();
    const job = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    await app.dispatcher.tick();
    await app.dispatcher.idle();
    expect(Job.parse((await inject('GET', `/api/jobs/${job.id}`)).json()).status).toBe('queued');
    expect(Pod.parse((await inject('GET', `/api/pods/${p.id}`)).json()).state).toBe('offline');
    pod = undefined;
  });

  it('refuses shots without a prompt or workflow', async () => {
    app = await makeApp();
    const { shot } = await shotWithPicture();
    const r = await inject('POST', `/api/shots/${shot.id}/submit`, {});
    expect(r.json().detail.code).toBe('NO_WORKFLOW');
  });

  it('runs a test render without a shot', async () => {
    const fam = await withBuiltin();
    await addPod();
    const t = await inject('POST', `/api/workflows/${fam.latest.id}/test`, {
      prompt: 'a red door',
    });
    expect(t.statusCode).toBe(202);
    const done = await settle(Job.parse(t.json()).id);
    expect(done).toMatchObject({
      kind: 'test',
      status: 'succeeded',
      shot_id: null,
      width: 960,
      height: 544,
    });
    expect(pod!.prompts[0]!.graph['6']).toBeUndefined();
  });
});

describe('built-ins that are no longer shipped', () => {
  it('a removed built-in stops being a default; a current one for its purpose takes over', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
    const file = (name: string) => JSON.stringify({ name, purpose: 'scene', graph: SAMPLE_GRAPH });
    const { rm } = await import('node:fs/promises');
    // An early build shipped an edit-model scene look; it became the scene default.
    await writeFile(path.join(builtinDir, 'scene-look-old.json'), file('Scene look (old)'));
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: builtinDir, DATA_DIR: dataDir });
    const before = (await inject('GET', '/api/workflow-defaults')).json();
    const old = before.scene as string;
    expect(old).toBeTruthy();
    // A project picked it too.
    const p = (await inject('POST', '/api/projects', { name: 'P' })).json().project;
    expect(
      (
        await inject('PUT', `/api/projects/${p.id}/workflow-defaults`, {
          purpose: 'scene',
          workflow_id: old,
        })
      ).statusCode,
    ).toBe(200);
    await app.close();

    // The update ships a new scene look and drops the old file.
    await rm(path.join(builtinDir, 'scene-look-old.json'));
    await writeFile(path.join(builtinDir, 'scene-look-new.json'), file('Scene look (new)'));
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: builtinDir, DATA_DIR: dataDir });
    const fams: WorkflowFamily[] = (await inject('GET', '/api/workflows?source=builtin'))
      .json()
      .map((f: unknown) => WorkflowFamily.parse(f));
    const next = fams.find((f) => f.name === 'Scene look (new)')!.live.id;
    expect((await inject('GET', '/api/workflow-defaults')).json().scene).toBe(next);
    expect(
      (await inject('GET', `/api/projects/${p.id}/workflow-defaults`)).json().project.scene,
    ).toBe(next);
  });
});
