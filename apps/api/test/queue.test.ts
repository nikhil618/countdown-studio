import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  Job,
  JobDetails,
  Pod,
  ProjectDetail,
  QueueCounts,
  Shot,
  WorkflowFamily,
} from '@studio/shared';
import { makeApp, writePrompt } from './helpers.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';

let app: FastifyInstance;
let fake: FakeComfy | undefined;

afterEach(async () => {
  await app?.close();
  await fake?.close();
  fake = undefined;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });
const jobs = async (q: string) =>
  z.array(Job).parse((await inject('GET', `/api/jobs?${q}`)).json());
const counts = async (q = '') =>
  QueueCounts.parse((await inject('GET', `/api/queue/counts${q}`)).json());

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  await writeFile(
    path.join(dir, 'text-to-video.json'),
    JSON.stringify({ name: 'Text to video', purpose: 'shot_video', graph: SAMPLE_GRAPH }),
  );
  app = await makeApp({ BUILTIN_WORKFLOWS_DIR: dir }, { dispatcher: { autostart: false } });
  const d = ProjectDetail.parse(
    (await inject('POST', '/api/projects', { name: 'Countdown', frame_shape: '16:9' })).json(),
  );
  const made = Shot.parse(
    (
      await inject('POST', `/api/projects/${d.project.id}/shots`, {
        request_id: 'r1',
        shots: [{ part: 'Sewer', title: 'Run', description: 'Kai runs.', duration_s: 5 }],
      })
    ).json().shots[0],
  );
  const shot = Shot.parse(await writePrompt(app, made.id, 'A boy runs.'));
  const fam = WorkflowFamily.parse((await inject('GET', '/api/workflows')).json()[0]);
  return { shot, workflowId: fam.versions.at(-1)!.id };
}

async function round() {
  await app.dispatcher.tick();
  await app.dispatcher.idle();
}

describe('queue', () => {
  it('holds every job while no pod is added, says why, and sends them once a pod passes Check', async () => {
    const { shot, workflowId } = await setup();
    const shotJob = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    const testJob = Job.parse(
      (await inject('POST', `/api/workflows/${workflowId}/test`, { prompt: 'a cat' })).json(),
    );
    await round();

    expect(await counts()).toEqual({
      held: 0,
      waiting: 2,
      sending: 0,
      done: 0,
      failed: 0,
      lost: 0,
    });
    const waiting = await jobs('group=waiting');
    expect(waiting.map((j) => j.id).sort()).toEqual([shotJob.id, testJob.id].sort());
    for (const j of waiting) expect(j.waiting_reason).toMatch(/No pod is added yet/);

    const shots = await jobs('type=shot');
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({ type: 'shot', label: `${shot.code}, Run` });
    expect(await jobs('type=test')).toMatchObject([
      { type: 'test', label: 'Test of Text to video' },
    ]);
    expect(await jobs('type=character')).toEqual([]);
    expect(await counts('?type=test')).toMatchObject({ waiting: 1 });

    fake = await startFakeComfy();
    Pod.parse(
      (
        await inject('POST', '/api/pods', {
          name: 'Pod 1',
          url: fake.url,
          auth: 'none',
          max_concurrent: 2,
        })
      ).json(),
    );
    for (let i = 0; i < 12 && (await counts()).done < 2; i++) await round();
    expect(await counts()).toMatchObject({ waiting: 0, sending: 0, done: 2 });
    const done = await jobs('group=done');
    expect(done.every((j) => j.waiting_reason === null)).toBe(true);
  });

  it('says when the only pod is down, and tries a test again', async () => {
    const { workflowId } = await setup();
    fake = await startFakeComfy();
    const pod = Pod.parse(
      (await inject('POST', '/api/pods', { name: 'Pod 1', url: fake.url, auth: 'none' })).json(),
    );
    await fake.close();
    fake = undefined;
    await inject('POST', `/api/pods/${pod.id}/check`, {});
    const t = Job.parse(
      (await inject('POST', `/api/workflows/${workflowId}/test`, { prompt: 'a cat' })).json(),
    );
    const [j] = await jobs('group=waiting');
    expect(j!.waiting_reason).toMatch(/No pod is answering \(Pod 1: /);

    const again = Job.parse(
      (await inject('POST', `/api/jobs/${t.id}/redo`, { same_seed: true })).json(),
    );
    expect(again).toMatchObject({ kind: 'test', status: 'queued', seed: t.seed, prompt: 'a cat' });
    expect(again.id).not.toBe(t.id);
  });

  it('pages back through history', async () => {
    const { workflowId } = await setup();
    for (let i = 0; i < 3; i++) {
      await inject('POST', `/api/workflows/${workflowId}/test`, { prompt: `p${i}` });
      await new Promise((r) => setTimeout(r, 5));
    }
    const first = await jobs('limit=2');
    expect(first.map((j) => j.prompt)).toEqual(['p2', 'p1']);
    const next = await jobs(`limit=2&before=${encodeURIComponent(first[1]!.created_at)}`);
    expect(next.map((j) => j.prompt)).toEqual(['p0']);
  });
  it('shows what a job sends: rebuilt while it waits, then exactly what went to the pod', async () => {
    const { workflowId } = await setup();
    const t = Job.parse(
      (await inject('POST', `/api/workflows/${workflowId}/test`, { prompt: 'a red fox' })).json(),
    );
    const details = async () =>
      JobDetails.parse((await inject('GET', `/api/jobs/${t.id}/details`)).json());

    const before = await details();
    expect(before.graph_source).toBe('rebuilt');
    expect(before.job.id).toBe(t.id);
    expect(before.placements).toContainEqual(
      expect.objectContaining({
        what: 'Prompt',
        node_id: '2',
        node_title: 'Positive',
        input: 'text',
        value: 'a red fox',
      }),
    );
    expect(before.placements).toContainEqual(
      expect.objectContaining({ what: 'Seed', node_id: '5', value: t.seed }),
    );
    expect(before.placements).toContainEqual(
      expect.objectContaining({ what: 'Picture 1', empty: 'removed', value: null }),
    );
    expect(before.graph['2']).toMatchObject({ inputs: { text: 'a red fox' } });
    expect(before.graph['6']).toBeUndefined();

    fake = await startFakeComfy();
    await inject('POST', '/api/pods', { name: 'Pod 1', url: fake.url, auth: 'none' });
    for (let i = 0; i < 12 && (await counts()).done < 1; i++) await round();
    const after = await details();
    expect(after.graph_source).toBe('sent');
    expect(after.comfy_prompt_id).toBe(fake.prompts[0]!.id);
    expect(after.graph).toEqual(fake.prompts[0]!.graph);

    expect((await inject('GET', '/api/jobs/nope/details')).statusCode).toBe(404);
  });
});
