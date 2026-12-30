import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  ImportResult,
  Job,
  Pod,
  ProblemList,
  ProjectDetail,
  Shot,
  ShotRender,
} from '@studio/shared';
import { shots as shotRows } from '../src/db/schema.js';
import { makeApp, multipart, png, writePrompt } from './helpers.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';

let app: FastifyInstance;
let fakes: FakeComfy[] = [];

afterEach(async () => {
  await app?.close();
  await Promise.all(fakes.map((f) => f.close()));
  fakes = [];
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function setup(podCount: number) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  await writeFile(
    path.join(dir, 'text-to-video.json'),
    JSON.stringify({ name: 'Text to video', purpose: 'shot_video', graph: SAMPLE_GRAPH }),
  );
  app = await makeApp(
    { BUILTIN_WORKFLOWS_DIR: dir },
    // Pods count as gone as soon as they miss a poll, so the test needn't wait a minute.
    { dispatcher: { autostart: false, lostAfterMs: 0, downPingMs: 0 } },
  );
  const pods: Pod[] = [];
  for (let i = 0; i < podCount; i++) {
    const f = await startFakeComfy();
    f.pollsToFinish = 2;
    fakes.push(f);
    const r = await inject('POST', '/api/pods', {
      name: `Pod ${i + 1}`,
      url: f.url,
      auth: 'none',
      max_concurrent: 2,
      hourly_rate: 2.5,
    });
    pods.push(Pod.parse(r.json()));
  }
  return pods;
}

async function shots(n: number) {
  const d = ProjectDetail.parse(
    (await inject('POST', '/api/projects', { name: 'Countdown', frame_shape: '16:9' })).json(),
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
  const made = (
    await inject('POST', `/api/projects/${d.project.id}/shots`, {
      request_id: 'r1',
      shots: Array.from({ length: n }, (_, i) => ({
        part: 'Sewer',
        title: `Shot ${i + 1}`,
        description: `Kai runs, take ${i + 1}.`,
        duration_s: 5,
      })),
    })
  )
    .json()
    .shots.map((s: unknown) => Shot.parse(s));
  for (const s of made as Shot[]) {
    await inject('PUT', `/api/shots/${s.id}/materials`, {
      expected_revision: s.revision,
      refs: [{ asset_id: kai.id, role: 'picture' }],
    });
    await writePrompt(app, s.id, '<Subject 1> runs.');
  }
  return { project: d.project, shots: made as Shot[] };
}

const allJobs = async (projectId: string) =>
  (await inject('GET', `/api/jobs?project_id=${projectId}`))
    .json()
    .map((j: unknown) => Job.parse(j)) as Job[];

async function round() {
  await app.dispatcher.tick();
  await app.dispatcher.idle();
}

async function until(pred: () => Promise<boolean>, max = 200) {
  for (let i = 0; i < max; i++) {
    if (await pred()) return;
    await round();
  }
  throw new Error('gave up waiting');
}

describe('pod pool', () => {
  it('spreads 20 shots across 3 pods and survives one pod dying mid-run', async () => {
    const pods = await setup(3);
    const { project, shots: list } = await shots(20);
    for (const s of list) {
      expect((await inject('POST', `/api/shots/${s.id}/submit`, {})).statusCode).toBe(202);
    }

    // Every pod takes two (its limit); the rest wait.
    await round();
    let jobs = await allJobs(project.id);
    for (const p of pods) {
      expect(jobs.filter((j) => j.pod_id === p.id && j.status !== 'queued')).toHaveLength(2);
    }
    expect(jobs.filter((j) => j.status === 'queued')).toHaveLength(14);

    // Run until pod 3 has begun one render, with another waiting behind it on the pod.
    const victim = pods[2]!;
    await until(async () => {
      jobs = await allJobs(project.id);
      const mine = jobs.filter((j) => j.pod_id === victim.id && j.status === 'running');
      return mine.some((j) => j.render_started_at) && mine.some((j) => !j.render_started_at);
    });
    const started = jobs.find(
      (j) => j.pod_id === victim.id && j.render_started_at && j.status === 'running',
    )!;
    const waiting = jobs.find(
      (j) => j.pod_id === victim.id && !j.render_started_at && j.status === 'running',
    )!;
    fakes[2]!.down = true;

    await until(async () => {
      jobs = await allJobs(project.id);
      return jobs.every((j) => ['succeeded', 'lost', 'failed'].includes(j.status));
    });
    const byId = new Map(jobs.map((j) => [j.id, j]));
    // The render that had begun waits for you; the one that hadn't moved to another pod.
    expect(byId.get(started.id)).toMatchObject({ status: 'lost', pod_id: victim.id });
    expect(byId.get(started.id)!.error).toMatch(/won’t restart by itself/);
    expect(byId.get(waiting.id)).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(byId.get(waiting.id)!.pod_id).not.toBe(victim.id);
    expect(jobs.filter((j) => j.status === 'succeeded')).toHaveLength(19);

    const pod3 = Pod.parse((await inject('GET', `/api/pods/${victim.id}`)).json());
    expect(pod3.state).toBe('offline');
    expect(pod3.down_since).not.toBeNull();
    expect(pod3.active_jobs).toBe(0);

    // Each live pod got Kai's picture once, however many shots it rendered.
    for (const f of fakes.slice(0, 2)) {
      expect(f.uploads).toHaveLength(1);
      expect(f.prompts.length).toBeGreaterThan(5);
    }
    const listed = (await inject('GET', '/api/pods')).json().map((p: unknown) => Pod.parse(p));
    expect(listed[0]!.files_cached).toBe(1);

    // Render the lost one on another pod.
    const moved = Job.parse((await inject('POST', `/api/jobs/${started.id}/move`, {})).json());
    expect(moved).toMatchObject({ status: 'queued', pod_id: null, error: null });
    await until(async () => (await allJobs(project.id)).every((j) => j.status === 'succeeded'));
    const after = (await allJobs(project.id)).find((j) => j.id === started.id)!;
    expect(after.pod_id).not.toBe(victim.id);

    // Every shot is back.
    for (const s of list) {
      expect(Shot.parse((await inject('GET', `/api/shots/${s.id}`)).json()).status).toBe(
        'succeeded',
      );
    }
    expect((await inject('GET', '/api/jobs?active=true')).json()).toEqual([]);
  });

  it('picks up a lost render when its pod comes back with it', async () => {
    const [p] = await setup(1);
    const { project, shots: list } = await shots(1);
    await inject('POST', `/api/shots/${list[0]!.id}/submit`, {});
    fakes[0]!.pollsToFinish = 3;
    await until(async () => !!(await allJobs(project.id))[0]!.render_started_at);
    fakes[0]!.down = true;
    await until(async () => (await allJobs(project.id))[0]!.status === 'lost');
    // While it is down, nothing is uploaded again, and the job keeps its pod.
    fakes[0]!.down = false;
    await until(async () => (await allJobs(project.id))[0]!.status === 'succeeded');
    const j = (await allJobs(project.id))[0]!;
    expect(j).toMatchObject({ pod_id: p!.id, error: null });
    expect(fakes[0]!.prompts).toHaveLength(1);
  });

  describe('after its pod was stopped for good', () => {
    const shotNow = async (id: string) =>
      Shot.parse((await inject('GET', `/api/shots/${id}`)).json());
    const viewNow = async (id: string) =>
      ShotRender.parse((await inject('GET', `/api/shots/${id}/render`)).json());
    async function loseOne() {
      const [p] = await setup(1);
      const { project, shots: list } = await shots(1);
      const shot = list[0]!;
      const old = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
      fakes[0]!.pollsToFinish = 3;
      await until(async () => !!(await allJobs(project.id))[0]!.render_started_at);
      expect((await shotNow(shot.id)).status).toBe('running');
      fakes[0]!.down = true;
      await until(async () => (await allJobs(project.id))[0]!.status === 'lost');
      const jobOf = async (id: string) => (await allJobs(project.id)).find((j) => j.id === id)!;
      return { pod: p!, project, shot, old, jobOf };
    }

    it('lets the shot render again, in place of the lost render', async () => {
      const { pod, shot, old, jobOf } = await loseOne();
      expect((await shotNow(shot.id)).status).toBe('failed');
      const v = await viewNow(shot.id);
      expect(v.job).toMatchObject({ id: old.id, busy: false });
      expect(v.job!.steps[2]).toMatchObject({ state: 'problem' });

      // The pod is removed, as it will not come back, and the shot is sent again.
      expect((await inject('DELETE', `/api/pods/${pod.id}`)).statusCode).toBe(204);
      const r = await inject('POST', `/api/shots/${shot.id}/submit`, {});
      expect(r.statusCode, r.body).toBe(202);
      const again = Job.parse(r.json());
      expect((await jobOf(old.id)).status).toBe('canceled');
      expect((await shotNow(shot.id)).status).toBe('queued');

      const f = await startFakeComfy();
      fakes.push(f);
      await inject('POST', '/api/pods', { name: 'New pod', url: f.url, auth: 'none' });
      await until(async () => (await jobOf(again.id)).status === 'succeeded');
      expect(f.prompts).toHaveLength(1);
      expect((await shotNow(shot.id)).status).toBe('succeeded');
    });

    it('takes the place of the lost render when sent in a batch', async () => {
      const { project, shot, old, jobOf } = await loseOne();
      const at = `/api/projects/${project.id}`;
      const staged = await inject('POST', `${at}/batch/stage`, { shot_ids: [shot.id] });
      expect(staged.statusCode, staged.body).toBeLessThan(300);
      expect((await jobOf(old.id)).status).toBe('lost');
      const sent = await inject('POST', `${at}/batch/send`);
      expect(sent.statusCode, sent.body).toBeLessThan(300);
      expect((await jobOf(old.id)).status).toBe('canceled');
      expect((await shotNow(shot.id)).status).toBe('queued');
    });

    it('says it is rendering again when the pod comes back with it', async () => {
      const { shot, old, jobOf } = await loseOne();
      fakes[0]!.pollsToFinish = 50;
      fakes[0]!.down = false;
      await until(async () => (await jobOf(old.id)).status === 'running');
      expect((await shotNow(shot.id)).status).toBe('running');
    });

    it('frees a shot left as rendering by an older version when the studio starts', async () => {
      const { shot } = await loseOne();
      app.dispatcher['db']
        .update(shotRows)
        .set({ status: 'running' })
        .where(eq(shotRows.id, shot.id))
        .run();
      app.dispatcher.recover();
      expect((await shotNow(shot.id)).status).toBe('failed');
    });
  });

  it('reports a lost render once, however often the studio restarts while its pod is down', async () => {
    await setup(1);
    const { project, shots: list } = await shots(1);
    await inject('POST', `/api/shots/${list[0]!.id}/submit`, {});
    fakes[0]!.pollsToFinish = 3;
    await until(async () => !!(await allJobs(project.id))[0]!.render_started_at);
    fakes[0]!.down = true;
    await until(async () => (await allJobs(project.id))[0]!.status === 'lost');

    for (let i = 0; i < 2; i++) {
      app.dispatcher.recover();
      await app.dispatcher.tick();
      await app.dispatcher.idle();
    }
    expect((await allJobs(project.id))[0]!.status).toBe('lost');
    const { items } = ProblemList.parse((await inject('GET', '/api/problems')).json());
    expect(items.filter((p) => p.kind === 'job_lost')).toHaveLength(1);

    // It is still picked up when the pod comes back with it.
    app.dispatcher.recover();
    fakes[0]!.down = false;
    await until(async () => (await allJobs(project.id))[0]!.status === 'succeeded');
  });

  it('marks a render lost when its pod restarts without it, and forgets its uploads', async () => {
    const [p] = await setup(1);
    const { project, shots: list } = await shots(2);
    await inject('POST', `/api/shots/${list[0]!.id}/submit`, {});
    fakes[0]!.pollsToFinish = 3;
    await until(async () => !!(await allJobs(project.id))[0]!.render_started_at);
    fakes[0]!.restart();
    await until(async () => (await allJobs(project.id))[0]!.status === 'lost');
    expect((await allJobs(project.id))[0]!.error).toMatch(/restarted/);

    // Moving it to the same pod is allowed once it is lost.
    const moved = Job.parse(
      (
        await inject('POST', `/api/jobs/${(await allJobs(project.id))[0]!.id}/move`, {
          pod_id: p!.id,
        })
      ).json(),
    );
    expect(moved.pinned_pod_id).toBe(p!.id);
    await until(async () => (await allJobs(project.id))[0]!.status === 'succeeded');

    // A pod that went down and came back uploads the picture again.
    fakes[0]!.down = true;
    await app.dispatcher.pingAll();
    fakes[0]!.down = false;
    await app.dispatcher.pingAll();
    expect(Pod.parse((await inject('GET', `/api/pods/${p!.id}`)).json()).files_cached).toBe(0);
    await inject('POST', `/api/shots/${list[1]!.id}/submit`, {});
    await until(async () => (await allJobs(project.id)).every((j) => j.status === 'succeeded'));
    expect(fakes[0]!.uploads).toHaveLength(2);
  });

  it('says which checked workflows are in use, as defaults and jobs change', async () => {
    const [p] = await setup(1);
    fakes[0]!.models = ['other.safetensors'];
    const main = (await inject('GET', '/api/workflow-defaults')).json().shot_video as string;
    const copy = (
      await inject('POST', `/api/workflows/${main}/duplicate`, { name: 'Old one' })
    ).json().id as string;
    await inject('POST', `/api/pods/${p!.id}/check`, {});
    const inUse = async () => {
      const [pod] = (await inject('GET', '/api/pods')).json();
      const checks = Pod.parse(pod).checks!;
      expect(checks.every((c) => c.missing_models.length === 1)).toBe(true);
      return Object.fromEntries(checks.map((c) => [c.workflow_id, c.in_use]));
    };
    expect(await inUse()).toEqual({ [main]: true, [copy]: false });

    // A waiting job needs it, without checking the pod again. Taken out, nothing does.
    const { project, shots: list } = await shots(1);
    await inject('POST', `/api/shots/${list[0]!.id}/submit`, { workflow_id: copy });
    expect(await inUse()).toEqual({ [main]: true, [copy]: true });
    const [j] = await allJobs(project.id);
    expect((await inject('POST', `/api/jobs/${j!.id}/cancel`, {})).statusCode).toBe(200);
    expect(await inUse()).toEqual({ [main]: true, [copy]: false });

    // So does a project that has it as its default.
    const set = await inject('PUT', `/api/projects/${project.id}/workflow-defaults`, {
      purpose: 'shot_video',
      workflow_id: copy,
    });
    expect(set.statusCode).toBe(200);
    expect(await inUse()).toEqual({ [main]: true, [copy]: true });
  });

  it('only sends a job to pods that have its nodes and models', async () => {
    const pods = await setup(2);
    fakes[0]!.classes = fakes[0]!.classes.filter((c) => c !== 'StartFrameEncode');
    fakes[1]!.models = ['other.safetensors'];
    const { project, shots: list } = await shots(1);
    await inject('POST', `/api/shots/${list[0]!.id}/submit`, {});
    await round();
    let [j] = await allJobs(project.id);
    expect(j!.status).toBe('queued');
    expect(j!.error).toMatch(/No pod has everything Text to video v1 needs/);
    const checked = (await inject('GET', '/api/pods')).json().map((x: unknown) => Pod.parse(x));
    expect(checked[0]!.checks![0]!.missing_nodes).toEqual(['StartFrameEncode']);
    expect(checked[1]!.checks![0]!.missing_models).toEqual(['model.safetensors']);

    // Fix pod 2 and check it again: the job goes there.
    fakes[1]!.models = ['model.safetensors'];
    await inject('POST', `/api/pods/${pods[1]!.id}/check`, {});
    await until(async () => (await allJobs(project.id))[0]!.status === 'succeeded');
    [j] = await allJobs(project.id);
    expect(j!.pod_id).toBe(pods[1]!.id);
    expect(fakes[0]!.prompts).toHaveLength(0);
  });

  it('moves a waiting or running render to the pod you pick', async () => {
    const pods = await setup(2);
    const { project, shots: list } = await shots(1);
    fakes[0]!.pollsToFinish = 50;
    fakes[1]!.pollsToFinish = 50;
    await inject('POST', `/api/shots/${list[0]!.id}/submit`, {});
    await round();
    await round();
    let [j] = await allJobs(project.id);
    expect(j!.status).toBe('running');
    const from = j!.pod_id!;
    const to = pods.find((p) => p.id !== from)!.id;
    const same = await inject('POST', `/api/jobs/${j!.id}/move`, { pod_id: from });
    expect(same.json().detail.code).toBe('SAME_POD');
    await inject('POST', `/api/jobs/${j!.id}/move`, { pod_id: to });
    // The render on the first pod was stopped there.
    expect(fakes[pods.findIndex((p) => p.id === from)]!.interrupted).toBe(1);
    fakes[pods.findIndex((p) => p.id === to)]!.pollsToFinish = 1;
    await until(async () => (await allJobs(project.id))[0]!.status === 'succeeded');
    [j] = await allJobs(project.id);
    expect(j!.pod_id).toBe(to);
    expect((await inject('POST', `/api/jobs/${j!.id}/move`, {})).json().detail.code).toBe(
      'JOB_FINISHED',
    );
  });

  it('gives up on a job after its pods keep going away before it starts', async () => {
    await setup(1);
    const { project, shots: list } = await shots(2);
    fakes[0]!.pollsToFinish = 1000;
    await inject('POST', `/api/shots/${list[0]!.id}/submit`, {});
    await inject('POST', `/api/shots/${list[1]!.id}/submit`, {});
    const second = async () => (await allJobs(project.id)).find((j) => j.shot_id === list[1]!.id)!;
    for (let i = 1; i <= 3; i++) {
      // It is on the pod, waiting behind the first shot...
      await until(async () => (await second()).status === 'running');
      expect((await second()).render_started_at).toBeNull();
      // ...when the pod goes away.
      fakes[0]!.down = true;
      await until(async () => (await second()).status !== 'running');
      fakes[0]!.down = false;
      await app.dispatcher.pingAll();
    }
    const j = await second();
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/Gave up after 3 tries/);
  });
});
