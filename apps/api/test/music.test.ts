import path from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Asset, Job, ProjectDetail, WorkflowFamily } from '@studio/shared';
import { analyse, asGraph } from '../src/comfy/graph.js';
import { applyMapping, checkMapping, suggestMapping } from '../src/comfy/mapping.js';
import { startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp } from './helpers.js';

const BUILTINS = path.resolve(import.meta.dirname, '../../../workflows/builtin');

let app: FastifyInstance;
let pod: FakeComfy | undefined;
afterEach(async () => {
  await app?.close();
  await pod?.close();
  pod = undefined;
  delete process.env.TEST_POD_PASSWORD;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function settleAll() {
  for (let i = 0; i < 40; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  }
}

const builtinGraph = () =>
  JSON.parse(readFileSync(path.join(BUILTINS, 'music-ace-step-1.5-xl-turbo.json'), 'utf8'))
    .graph as Record<string, { class_type: string }>;

const ACE_GRAPH = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'acestep.safetensors' } },
  '5': {
    class_type: 'TextEncodeAceStepAudio1.5',
    inputs: { clip: ['1', 0], tags: 'lofi', lyrics: '', seed: 0, duration: 120 },
  },
  '7': { class_type: 'EmptyAceStep1.5LatentAudio', inputs: { seconds: 120, batch_size: 1 } },
  '8': { class_type: 'KSampler', inputs: { seed: 0, positive: ['5', 0], latent_image: ['7', 0] } },
  '10': { class_type: 'SaveAudioMP3', inputs: { audio: ['8', 0], filename_prefix: 'x' } },
};

describe('music workflows', () => {
  it('guesses the style, lyrics and length nodes of an uploaded music workflow', () => {
    const graph = asGraph(ACE_GRAPH);
    const m = suggestMapping(analyse(graph));
    expect(m.prompt).toEqual([{ node_id: '5', input: 'tags' }]);
    expect(m.lyrics).toEqual([{ node_id: '5', input: 'lyrics' }]);
    expect(m.duration).toEqual(
      expect.arrayContaining([
        { node_id: '5', input: 'duration' },
        { node_id: '7', input: 'seconds' },
      ]),
    );
    expect(m.output_node_id).toBe('10');
    expect(checkMapping(m, graph, 'audio')).toEqual([]);
    expect(checkMapping({ ...m, duration: [] }, graph, 'audio')).toContain(
      'Choose where the length goes',
    );
    const g = applyMapping(graph, m, {
      prompt: 'synthwave',
      width: 0,
      height: 0,
      seed: 7,
      pictures: [],
      audios: [],
      duration_s: 45,
      lyrics: '[Verse]\nhello',
    });
    expect(g['5']!.inputs).toMatchObject({
      tags: 'synthwave',
      lyrics: '[Verse]\nhello',
      duration: 45,
    });
    expect(g['7']!.inputs.seconds).toBe(45);
  });

  it('makes tracks with the built-in, then saves each one to the Library and the project', async () => {
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS });
    const fams = (await inject('GET', '/api/workflows'))
      .json()
      .map((f: unknown) => WorkflowFamily.parse(f));
    const music = fams.find((f: WorkflowFamily) => f.purpose === 'music')!;
    expect(music.live.kind).toBe('audio');
    expect(music.live.mapping_problems).toEqual([]);
    expect((await inject('GET', '/api/workflow-defaults')).json().music).toBe(music.live.id);

    const pid = ProjectDetail.parse(
      (await inject('POST', '/api/projects', { name: 'Countdown' })).json(),
    ).project.id;
    const res = await inject('POST', '/api/music', {
      name: 'Main theme',
      style: 'Cinematic orchestral, hopeful, 90 BPM',
      lyrics: '',
      duration_s: 45,
      count: 2,
      project_id: pid,
    });
    expect(res.statusCode).toBe(202);
    const jobs = (res.json() as unknown[]).map((j) => Job.parse(j));
    expect(jobs.map((j) => j.label)).toEqual(['Music: Main theme 1', 'Music: Main theme 2']);
    expect(jobs.every((j) => j.type === 'music' && j.status === 'queued')).toBe(true);
    expect(new Set(jobs.map((j) => j.seed)).size).toBe(2);

    // Only music jobs: a pod runs them once one is added.
    process.env.TEST_POD_PASSWORD = 'sesame';
    pod = await startFakeComfy({ password: 'sesame' });
    pod.ext = 'mp3';
    pod.classes = Object.values(builtinGraph()).map((n) => n.class_type);
    pod.pollsToFinish = 0;
    await inject('POST', '/api/pods', {
      name: 'Pod 5090',
      url: pod.url,
      username: 'studio',
      password_env: 'TEST_POD_PASSWORD',
      max_concurrent: 2,
    });
    await settleAll();

    const sent = pod.prompts[0]!.graph;
    expect(sent['5']!.inputs).toMatchObject({
      tags: 'Cinematic orchestral, hopeful, 90 BPM',
      lyrics: '',
      duration: 45,
    });
    expect(sent['7']!.inputs.seconds).toBe(45);
    expect(sent['8']!.inputs.seed).toBe(sent['5']!.inputs.seed);

    for (const j of jobs) {
      const done = Job.parse((await inject('GET', `/api/jobs/${j.id}`)).json());
      expect(done.status).toBe('succeeded');
      expect(done.outputs[0]!.mime).toBe('audio/mpeg');
    }
    const tracks = (await inject('GET', '/api/library?kind=music'))
      .json()
      .map((a: unknown) => Asset.parse(a));
    expect(tracks.map((a: Asset) => a.name).sort()).toEqual(['Main theme 1', 'Main theme 2']);
    expect(tracks[0]!.notes).toContain('Style: Cinematic orchestral');
    expect(tracks[0]!.notes).toContain('Instrumental');
    expect(tracks.every((a: Asset) => a.projects.some((p) => p.project_id === pid))).toBe(true);
    expect((await inject('GET', '/api/queue/counts?type=music')).json()).toMatchObject({ done: 2 });
  });

  it('refuses bad music requests', async () => {
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS });
    expect(
      (await inject('POST', '/api/music', { name: 'x', style: 'y', duration_s: 2 })).statusCode,
    ).toBe(422);
    expect(
      (
        await inject('POST', '/api/music', {
          name: 'x',
          style: 'y',
          workflow_id: 'wf_missing',
        })
      ).statusCode,
    ).toBe(404);
  });
});
