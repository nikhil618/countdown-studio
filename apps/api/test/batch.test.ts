import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  Batch,
  Costs,
  ImportResult,
  IssueList,
  Job,
  Preflight,
  ProjectBatches,
  ProjectDetail,
  Shot,
  StageResult,
  type StudioEvent,
} from '@studio/shared';
import { makeApp, multipart, png, writePrompt } from './helpers.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { jobs, llmCalls } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import type { Db } from '../src/db/index.js';
import { openDb } from '../src/db/index.js';
import { runTool, type ToolEnv } from '../src/llm/tools.js';

let app: FastifyInstance;
let fakes: FakeComfy[] = [];
let db: Db;

afterEach(async () => {
  await app?.close();
  await Promise.all(fakes.map((f) => f.close()));
  fakes = [];
  db?.$client.close();
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function setup(opts: { pods?: number; shots?: number; graph?: object } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  await writeFile(
    path.join(dir, 'text-to-video.json'),
    JSON.stringify({
      name: 'Text to video',
      purpose: 'shot_video',
      graph: opts.graph ?? SAMPLE_GRAPH,
    }),
  );
  db = openDb(':memory:');
  app = await makeApp(
    { BUILTIN_WORKFLOWS_DIR: dir },
    { db, dispatcher: { autostart: false }, eventsMs: 1e9 },
  );
  for (let i = 0; i < (opts.pods ?? 2); i++) {
    const f = await startFakeComfy();
    fakes.push(f);
    await inject('POST', '/api/pods', {
      name: `Pod ${i + 1}`,
      url: f.url,
      auth: 'none',
      max_concurrent: 2,
      hourly_rate: 3.6,
    });
  }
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
  const shots = (
    await inject('POST', `/api/projects/${d.project.id}/shots`, {
      request_id: 'r1',
      shots: Array.from({ length: opts.shots ?? 6 }, (_, i) => ({
        part: 'Sewer',
        title: `Shot ${i + 1}`,
        description: `Kai runs, beat ${i + 1}.`,
        duration_s: 6,
      })),
    })
  )
    .json()
    .shots.map((s: unknown) => Shot.parse(s)) as Shot[];
  for (const s of shots) {
    await inject('PUT', `/api/shots/${s.id}/materials`, {
      expected_revision: s.revision,
      refs: [{ asset_id: kai.id, role: 'picture' }],
    });
    await writePrompt(app, s.id, '<Subject 1> runs.');
  }
  return { project: d.project, shots, kai };
}

async function round() {
  await app.dispatcher.tick();
  await app.dispatcher.idle();
}

const batches = async (pid: string) =>
  ProjectBatches.parse((await inject('GET', `/api/projects/${pid}/batch`)).json());

describe('batches', () => {
  it('keeps shots that break the prompt guide out of the batch', async () => {
    const { project, shots, kai } = await setup({ shots: 3 });
    const words = 'a lean teenage boy in a slate-blue hoodie';
    await inject('PATCH', `/api/library/character/${kai.id}`, { exact_words: words });
    const prompt = (identity: string, action: string) => ({
      refmap: 'Create a 6-second 16:9 video. <Subject 1> is the character Kai.',
      identity,
      action,
      camera: 'Wide shot.',
    });
    const set = async (s: Shot, sections: Record<string, string>) => {
      const cur = Shot.parse((await inject('GET', `/api/shots/${s.id}`)).json());
      const r = await inject('PATCH', `/api/shots/${s.id}`, {
        expected_revision: cur.revision,
        prompt_sections: sections,
      });
      expect(r.statusCode).toBe(200);
    };
    await set(shots[0]!, prompt(`<Subject 1> is ${words}.`, '<Subject 1> runs. He trips.'));
    // A hand-retyped identity is replaced by the library's words, so it stages.
    await set(shots[1]!, prompt('<Subject 1> is a boy in a blue hoodie.', '<Subject 1> runs.'));
    // An older-layout prompt keeps its retyped look and is held back.
    await set(shots[2]!, { characters: 'Kai, a boy in a blue hoodie.', timeline: 'Kai runs.' });

    const pf = Preflight.parse(
      (await inject('GET', `/api/shots/${shots[0]!.id}/preflight`)).json(),
    );
    expect(pf.ok).toBe(true);
    expect(pf.warnings.map((w) => w.code)).toContain('UNTAGGED_PRONOUN');

    const staged = StageResult.parse(
      (await inject('POST', `/api/projects/${project.id}/batch/stage`, {})).json(),
    );
    expect(staged.batch.jobs.map((j) => j.shot_id)).toEqual([shots[0]!.id, shots[1]!.id]);
    expect(
      Object.fromEntries(staged.skipped.map((p) => [p.code, p.problems.map((x) => x.code)])),
    ).toEqual({
      [shots[2]!.code]: ['IDENTITY_MISMATCH', 'UNTAGGED_REF'],
    });

    // Submitting straight to the queue runs the same checks.
    const r = await inject('POST', `/api/shots/${shots[2]!.id}/submit`, {});
    expect(r.statusCode).toBe(400);
    expect(r.json().detail.code).toBe('IDENTITY_MISMATCH');
  });

  it('sends exact words saved after the prompt was written', async () => {
    const { shots, kai } = await setup({ shots: 1 });
    const id = shots[0]!.id;
    const cur = async () => Shot.parse((await inject('GET', `/api/shots/${id}`)).json());
    // Written while Kai had no exact words, so the identity paragraph was empty.
    await inject('PATCH', `/api/shots/${id}`, {
      expected_revision: (await cur()).revision,
      prompt_sections: {
        refmap: 'Create a 6-second 16:9 video. <Subject 1> is the character Kai.',
        identity: '',
        action: '<Subject 1> runs.',
      },
    });
    await inject('PATCH', `/api/library/character/${kai.id}`, { exact_words: 'a lean boy' });
    expect((await cur()).prompt_sections!.identity).toBe('<Subject 1> is a lean boy.');
    const pf = Preflight.parse((await inject('GET', `/api/shots/${id}/preflight`)).json());
    expect(pf.problems).toEqual([]);
    // Changed again later: the render still gets the library's words.
    await inject('PATCH', `/api/library/character/${kai.id}`, {
      exact_words: 'a lean boy, soaked',
    });
    const job = Job.parse((await inject('POST', `/api/shots/${id}/submit`, {})).json());
    expect(job.prompt).toContain('<Subject 1> is a lean boy, soaked.');
  });

  it('checks every <Subject N> against the picture the job sends in slot N', async () => {
    // A workflow with two picture slots.
    const graph = {
      ...SAMPLE_GRAPH,
      '9': { class_type: 'LoadImage', inputs: { image: 'b.png' }, _meta: { title: 'Ref 2' } },
    };
    const { project, shots, kai } = await setup({ shots: 1, graph });
    const imp = await app.inject({
      method: 'POST',
      url: '/api/library/import',
      ...multipart(
        { kind: 'prop', name: 'Bag', project_id: project.id },
        { name: 'bag.png', type: 'image/png', data: png(2) },
      ),
    });
    const bag = ImportResult.parse(imp.json()).asset;
    await inject('PATCH', `/api/library/character/${kai.id}`, { exact_words: 'a lean boy' });
    await inject('PATCH', `/api/library/prop/${bag.id}`, { exact_words: 'a paper bag' });
    const cur = async () => Shot.parse((await inject('GET', `/api/shots/${shots[0]!.id}`)).json());
    const refs = async (ids: string[]) =>
      inject('PUT', `/api/shots/${shots[0]!.id}/materials`, {
        expected_revision: (await cur()).revision,
        refs: ids.map((asset_id) => ({ asset_id, role: 'picture' })),
      });
    await refs([bag.id, kai.id]);
    await inject('PATCH', `/api/shots/${shots[0]!.id}`, {
      expected_revision: (await cur()).revision,
      prompt_sections: {
        refmap:
          'Create a 6-second 16:9 video. <Subject 1> is the prop Bag. <Subject 2> is the character Kai.',
        identity: '<Subject 1> is a paper bag. <Subject 2> is a lean boy.',
        action: '<Subject 2> grabs the bag <Subject 1>.',
      },
    });
    const ok = Preflight.parse(
      (await inject('GET', `/api/shots/${shots[0]!.id}/preflight`)).json(),
    );
    expect(ok.problems).toEqual([]);
    const job = Job.parse((await inject('POST', `/api/shots/${shots[0]!.id}/submit`, {})).json());
    const sent = db.select().from(jobs).where(eq(jobs.id, job.id)).get()!;
    expect(sent.inputs.pictures.map((p) => p.filename)).toEqual(['Bag', 'Kai']);

    // The refs are swapped after the prompt was written: the tags follow their assets.
    await refs([kai.id, bag.id]);
    expect((await cur()).prompt_sections).toEqual({
      refmap:
        'Create a 6-second 16:9 video. <Subject 1> is the character Kai. <Subject 2> is the prop Bag. Use the references only for how each one looks, not for pose, framing or background.',
      identity: '<Subject 1> is a lean boy. <Subject 2> is a paper bag.',
      action: '<Subject 1> grabs the bag <Subject 2>.',
    });
    const again = await inject('POST', `/api/shots/${shots[0]!.id}/submit`, {});
    expect(again.statusCode).toBe(202);
    const log = IssueList.parse((await inject('GET', '/api/issues')).json()).items;
    expect(log.filter((i) => i.job_id === Job.parse(again.json()).id).map((i) => i.code)).toEqual(
      expect.arrayContaining(['TAGS_RENUMBERED', 'OPENING_LINE', 'EXACT_WORDS']),
    );

    // A reference map written by hand is left alone, so a wrong tag still stops the render.
    await inject('PATCH', `/api/shots/${shots[0]!.id}`, {
      expected_revision: (await cur()).revision,
      prompt_sections: {
        refmap: 'My film. <Subject 1> is Bag. <Subject 2> is Kai.',
        action: '<Subject 2> grabs the bag <Subject 1>.',
      },
    });
    const bad = await inject('POST', `/api/shots/${shots[0]!.id}/submit`, {});
    expect(bad.json().detail.code).toBe('REF_ORDER_MISMATCH');
    expect(bad.json().detail.message).toContain('<Subject 1> is Bag, but picture slot 1 sends Kai');
  });

  it('stages and sends a whole storyboard in two calls, with live events and a cost table', async () => {
    const { project, shots } = await setup();
    const events: StudioEvent[] = [];
    const stop = app.events.subscribe((e) => events.push(e));

    // Call 1: stage everything.
    const staged = StageResult.parse(
      (await inject('POST', `/api/projects/${project.id}/batch/stage`, {})).json(),
    );
    expect(staged.skipped).toEqual([]);
    expect(staged.batch).toMatchObject({ number: 1, state: 'draft', counts: { staged: 6 } });
    // Nothing renders while it is only staged.
    await round();
    expect(fakes.every((f) => f.prompts.length === 0)).toBe(true);
    app.events.poll();
    expect(events.filter((e) => e.type === 'job' && e.status === 'staged')).toHaveLength(6);

    // Call 2: send it.
    const sent = Batch.parse(
      (await inject('POST', `/api/projects/${project.id}/batch/send`)).json(),
    );
    expect(sent).toMatchObject({ state: 'running', counts: { waiting: 6, staged: 0 } });
    expect((await batches(project.id)).draft).toBeNull();

    for (let i = 0; i < 30; i++) {
      await round();
      app.events.poll();
      const b = (await batches(project.id)).current!;
      if (b.state === 'done') break;
    }
    const done = (await batches(project.id)).current!;
    expect(done).toMatchObject({ state: 'done', counts: { done: 6 } });
    const jobEvents = events.filter((e) => e.type === 'job');
    expect(jobEvents.filter((e) => e.status === 'succeeded')).toHaveLength(6);
    expect(jobEvents.some((e) => e.status === 'running')).toBe(true);
    expect(events.some((e) => e.type === 'batch' && e.state === 'running')).toBe(true);
    stop();

    // Director tokens on one shot, and some on the project as a whole.
    db.insert(llmCalls)
      .values([
        {
          purpose: 'shot_prompt',
          promptVersion: 1,
          model: 'claude-opus-5-5',
          projectId: project.id,
          shotId: shots[0]!.id,
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 50,
          cacheWriteTokens: 0,
          createdAt: new Date().toISOString(),
        },
        {
          purpose: 'director',
          promptVersion: 1,
          model: 'claude-opus-5-5',
          projectId: project.id,
          inputTokens: 300,
          outputTokens: 100,
          createdAt: new Date().toISOString(),
        },
      ])
      .run();
    const costs = Costs.parse((await inject('GET', `/api/projects/${project.id}/costs`)).json());
    expect(costs.rows).toHaveLength(6);
    expect(costs.rows[0]).toMatchObject({
      code: 'S1-C1',
      takes: 1,
      tokens: { input: 1000, output: 200, cache_read: 50, total: 1250 },
    });
    expect(costs.rows[0]!.last).toMatchObject({ status: 'succeeded', workflow_version: 1 });
    expect(costs.rows[0]!.dollars).not.toBeNull();
    expect(costs.other_tokens.total).toBe(400);
    expect(costs.total).toMatchObject({ takes: 6, tokens: { total: 1650 } });
    const forBatch = Costs.parse(
      (await inject('GET', `/api/projects/${project.id}/costs?batch_id=${done.id}`)).json(),
    );
    expect(forBatch.rows).toHaveLength(6);
    expect(forBatch.total.tokens.total).toBe(1250);

    // The next stage starts Batch 2.
    const again = StageResult.parse(
      (
        await inject('POST', `/api/projects/${project.id}/batch/stage`, {
          shot_ids: [shots[0]!.id],
        })
      ).json(),
    );
    expect(again.batch.number).toBe(2);
  });

  it('stop holds what has not started; keep going sends the rest', async () => {
    const { project } = await setup({ pods: 1, shots: 5 });
    fakes[0]!.pollsToFinish = 3;
    await inject('POST', `/api/projects/${project.id}/batch/stage`, {});
    await inject('POST', `/api/projects/${project.id}/batch/send`);
    await round();
    const stopped = Batch.parse(
      (await inject('POST', `/api/projects/${project.id}/batch/stop`)).json(),
    );
    expect(stopped.state).toBe('stopped');
    for (let i = 0; i < 15; i++) await round();
    let b = (await batches(project.id)).current!;
    // The two already on the pod finished; three wait.
    expect(b.counts).toMatchObject({ done: 2, waiting: 3 });
    expect(b.state).toBe('stopped');
    expect(fakes[0]!.prompts).toHaveLength(2);

    await inject('POST', `/api/projects/${project.id}/batch/resume`);
    for (let i = 0; i < 40; i++) {
      await round();
      b = (await batches(project.id)).current!;
      if (b.state === 'done') break;
    }
    expect(b).toMatchObject({ state: 'done', counts: { done: 5 } });
  });

  it('runs preflight before staging and reports what it left out', async () => {
    const { project, shots } = await setup({ shots: 3 });
    await inject('PATCH', `/api/shots/${shots[1]!.id}`, {
      expected_revision: 3,
      duration_s: 30,
    });
    // A description alone is not enough to render.
    await inject('PATCH', `/api/shots/${shots[2]!.id}`, {
      expected_revision: 3,
      prompt_sections: { action: '' },
    });
    const pf = Preflight.parse(
      (await inject('GET', `/api/shots/${shots[1]!.id}/preflight`)).json(),
    );
    expect(pf.ok).toBe(false);
    expect(pf.problems.map((p) => p.code)).toEqual(['BAD_DURATION']);
    const ok = Preflight.parse(
      (await inject('GET', `/api/shots/${shots[0]!.id}/preflight`)).json(),
    );
    expect(ok).toMatchObject({ ok: true, problems: [] });

    const r = StageResult.parse(
      (await inject('POST', `/api/projects/${project.id}/batch/stage`, {})).json(),
    );
    expect(r.batch.counts.staged).toBe(1);
    expect(r.skipped.map((s) => [s.code, s.problems[0]!.code])).toEqual([
      ['S1-C2', 'BAD_DURATION'],
      ['S1-C3', 'NO_PROMPT'],
    ]);
    // Staging the same shot twice is reported, not doubled.
    const twice = StageResult.parse(
      (
        await inject('POST', `/api/projects/${project.id}/batch/stage`, {
          shot_ids: [shots[0]!.id],
        })
      ).json(),
    );
    expect(twice.batch.counts.staged).toBe(1);
    expect(twice.skipped[0]!.problems[0]!.code).toBe('ALREADY_STAGED');
    // Submitting runs the same check.
    const sub = await inject('POST', `/api/shots/${shots[1]!.id}/submit`, {});
    expect(sub.json().detail.code).toBe('BAD_DURATION');
    const bare = await inject('POST', `/api/shots/${shots[2]!.id}/submit`, {});
    expect(bare.statusCode).toBe(400);
    expect(bare.json().detail).toMatchObject({
      code: 'NO_PROMPT',
      problems: [{ code: 'NO_PROMPT' }],
    });
    // Shots passed over because they have no prompt yet stay out of the issue log.
    const log = IssueList.parse((await inject('GET', '/api/issues')).json()).items;
    expect(log.filter((i) => i.code === 'NO_PROMPT').map((i) => i.count)).toEqual([1]);

    // Take it out of the batch again.
    const jobId = r.batch.jobs[0]!.id;
    expect((await inject('DELETE', `/api/projects/${project.id}/batch/${jobId}`)).statusCode).toBe(
      204,
    );
    expect((await batches(project.id)).draft!.counts).toMatchObject({ staged: 0, canceled: 1 });
    expect((await inject('POST', `/api/projects/${project.id}/batch/send`)).statusCode).toBe(409);
  });

  it('makes another take with redo and chooses the take in the cut', async () => {
    const { shots } = await setup({ pods: 1, shots: 1 });
    const s = shots[0]!;
    const first = Job.parse(
      (
        await inject('POST', `/api/shots/${s.id}/submit`, {
          seed: 7,
          size: { width: 832, height: 480 },
        })
      ).json(),
    );
    for (let i = 0; i < 5; i++) await round();
    const same = Job.parse(
      (await inject('POST', `/api/jobs/${first.id}/redo`, { same_seed: true })).json(),
    );
    expect(same).toMatchObject({
      seed: 7,
      width: 832,
      height: 480,
      workflow_id: first.workflow_id,
    });
    const fresh = Job.parse((await inject('POST', `/api/jobs/${first.id}/redo`, {})).json());
    expect(fresh.seed).not.toBe(7);
    for (let i = 0; i < 10; i++) await round();

    const bad = await inject('PUT', `/api/shots/${s.id}/cut`, { job_id: 'job_nope' });
    expect(bad.statusCode).toBe(404);
    const cut = Shot.parse(
      (await inject('PUT', `/api/shots/${s.id}/cut`, { job_id: same.id })).json(),
    );
    expect(cut.cut_job_id).toBe(same.id);
    const out = Shot.parse(
      (await inject('PUT', `/api/shots/${s.id}/cut`, { job_id: null })).json(),
    );
    expect(out.cut_job_id).toBeNull();
  });

  it('lets the Director stage shots but not send them', async () => {
    const { project, shots } = await setup({ shots: 2 });
    await inject('PATCH', `/api/shots/${shots[1]!.id}`, { expected_revision: 3, duration_s: 2 });
    let changed = 0;
    const env = {
      db,
      projectId: project.id,
      turnId: 't1',
      toolUseId: 'u1',
      call: {} as ToolEnv['call'],
      kick: () => {},
      onProposal: () => {},
      onShotsChanged: () => changed++,
    } satisfies ToolEnv;
    const r = await runTool(env, 'stage_render', { shots: ['S1-C1', 'S1-C2'] });
    expect(r.ok).toBe(true);
    expect(r.result).toMatch(/Staged S1-C1 in Batch 1/);
    expect(r.result).toMatch(/Left out: S1-C2: Shots run 4 to 15 seconds/);
    expect(changed).toBe(1);
    const b = await batches(project.id);
    expect(b.draft!.counts.staged).toBe(1);
    expect(b.current).toBeNull();
  });
});
