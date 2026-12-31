import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetBuild, AssetDetail, Job, ProjectDetail, QueueCounts } from '@studio/shared';
import { fakeLlm } from './fake-llm.js';
import { startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp } from './helpers.js';
import Database from 'better-sqlite3';
import { MIGRATIONS } from '../src/db/migrations.js';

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
const getBuild = async (id: string) =>
  AssetBuild.parse((await inject('GET', `/api/asset-builds/${id}`)).json());
const counts = async () => QueueCounts.parse((await inject('GET', '/api/queue/counts')).json());

async function settleAll() {
  for (let i = 0; i < 40; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  }
}

function builtinClasses(): string[] {
  const classes = new Set<string>();
  for (const f of readdirSync(BUILTINS).filter((x) => x.endsWith('.json'))) {
    const g = JSON.parse(readFileSync(path.join(BUILTINS, f), 'utf8')).graph;
    for (const n of Object.values(g) as { class_type: string }[]) classes.add(n.class_type);
  }
  return [...classes];
}

async function addPod() {
  process.env.TEST_POD_PASSWORD = 'sesame';
  pod = await startFakeComfy({ password: 'sesame' });
  pod.ext = 'png';
  pod.pollsToFinish = 0;
  pod.classes = builtinClasses();
  pod.pngFor = (f) => Buffer.from(`png ${f}`);
  await inject('POST', '/api/pods', {
    name: 'Pod 5090',
    url: pod.url,
    username: 'studio',
    password_env: 'TEST_POD_PASSWORD',
    max_concurrent: 4,
  });
}

/** A builder that makes looks from the first message and answers "Pick one." after. */
const looksLlm = (prompt: string) =>
  fakeLlm((p) => {
    const last = JSON.stringify(p.messages.at(-1)!.content);
    if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Pick one.' }] };
    return {
      content: [
        { type: 'tool_use', id: 'a', name: 'make_looks', input: { prompt, note: 'First' } },
      ],
    };
  });

/** A character with looks on the way. `all` also asks for every view beside the full sheet. */
async function startCharacter(name = 'Kai', all = true) {
  const pid = ProjectDetail.parse(
    (await inject('POST', '/api/projects', { name: 'Countdown' })).json(),
  ).project.id;
  const b = AssetBuild.parse(
    (
      await inject('POST', '/api/asset-builds', {
        hold_views: true,
        kind: 'character',
        name,
        project_id: pid,
      })
    ).json(),
  );
  await inject('POST', `/api/asset-builds/${b.id}/messages`, { text: `${name}, hood up` });
  if (all)
    for (const view of ['Turnaround', 'Bust', 'Face'])
      await inject('POST', `/api/asset-builds/${b.id}/views`, { name: view });
  return { pid, id: b.id };
}

describe('exact words from the chat', () => {
  it('come with the first round, and a later round leaves them alone', async () => {
    let n = 0;
    const fake = fakeLlm((p) => {
      if (JSON.stringify(p.messages.at(-1)!.content).includes('tool_result'))
        return { content: [{ type: 'text', text: 'Pick one.' }] };
      const input = { prompt: 'A boy', note: 'Round', words: `Kai, take ${++n}` };
      return { content: [{ type: 'tool_use', id: `a${n}`, name: 'make_looks', input }] };
    });
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    const { id } = await startCharacter('Kai', false);
    expect((await getBuild(id)).exact_words).toBe('Kai, take 1');
    const tools = fake.requests[0]!.tools as { name: string }[];
    const tool = tools.find((t) => t.name === 'make_looks');
    expect(tool).toMatchObject({ input_schema: { required: ['prompt', 'note', 'words'] } });
    await inject('POST', `/api/asset-builds/${id}/messages`, { text: 'Older' });
    const b = await getBuild(id);
    expect(b.rounds).toHaveLength(2);
    expect(b.exact_words).toBe('Kai, take 1');
  });
});

describe('views on hold until a look is approved', () => {
  it('lines up the usual views while looks render, and sends them with the approved look', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie, hood up');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    const { id } = await startCharacter();

    let b = await getBuild(id);
    expect(b.hold_views).toBe(true);
    expect(b.views.map((v) => [v.name, v.status])).toEqual([
      ['Turnaround', 'held'],
      ['Bust', 'held'],
      ['Face', 'held'],
      ['Full sheet', 'held'],
    ]);
    expect(new Set(b.views.map((v) => v.job_id)).size).toBe(4);
    expect(b.views[0]!.waiting_for).toBe('Made once you approve a look.');
    expect(await counts()).toMatchObject({ held: 4, waiting: 2 });

    // The Queue shows it on hold, with the build's name.
    const held = (await inject('GET', '/api/jobs?group=held'))
      .json()
      .map((j: unknown) => Job.parse(j));
    expect(held).toHaveLength(4);
    expect(held[0]!.waiting_reason).toBe("On hold until you approve Kai's look.");
    expect(held[0]!.build_id).toBe(id);
    // A held job can't be moved to a pod.
    expect((await inject('POST', `/api/jobs/${held[0]!.id}/move`, {})).statusCode).toBe(409);

    // While the looks wait: a note on the Bust and an extra view, both kept on hold.
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${id}/views/Bust/retry`, { note: 'Less smile' })
      ).json(),
    );
    expect(b.views.every((v) => v.status === 'held')).toBe(true);
    expect(b.views.map((v) => v.note)).toEqual(['', 'Less smile', '', '']);
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${id}/views`, {
          name: 'Hood down',
          ask: 'a close-up of the face with the hood pushed back',
        })
      ).json(),
    );
    expect(b.views.map((v) => [v.name, v.status, v.extra])).toEqual([
      ['Turnaround', 'held', false],
      ['Bust', 'held', false],
      ['Face', 'held', false],
      ['Full sheet', 'held', false],
      ['Hood down', 'held', true],
    ]);
    const dup = await inject('POST', `/api/asset-builds/${id}/views`, {
      name: 'hood down',
      ask: 'x',
    });
    expect(dup.statusCode).toBe(409);

    // A pod comes up: only the looks go; held views never reach it.
    await addPod();
    await settleAll();
    expect(pod!.prompts).toHaveLength(2);
    b = await getBuild(id);
    expect(b.views.every((v) => v.status === 'held')).toBe(true);

    // Approving a look sends everything that was lined up, with that look and the note.
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${id}/look`, {
          job_id: b.rounds[0]!.options[1]!.job_id,
        })
      ).json(),
    );
    expect(b.views.map((v) => v.status)).toEqual([
      'waiting',
      'waiting',
      'waiting',
      'waiting',
      'waiting',
    ]);
    expect(b.chat.at(-1)!.text).toContain('on hold are on their way');
    expect((await counts()).held).toBe(0);
    expect(held[0]!.id).not.toBe(b.views[0]!.job_id);
    expect((await inject('GET', `/api/jobs/${held[0]!.id}`)).statusCode).toBe(404);
    await settleAll();
    b = await getBuild(id);
    expect(b.views.map((v) => v.status)).toEqual(['ready', 'ready', 'ready', 'ready', 'ready']);
    const sent = pod!.prompts.slice(2).map((p) => JSON.stringify(p.graph));
    expect(sent).toHaveLength(5);
    expect(sent.some((g) => g.includes('Less smile') && g.includes('hood up'))).toBe(true);
    expect(sent.some((g) => g.includes('hood pushed back'))).toBe(true);

    // Accept every view, then save; the extra view is kept.
    await inject('POST', `/api/asset-builds/${id}/views/all/accept`);
    const saved = await inject('POST', `/api/asset-builds/${id}/save`, { add_to_project: true });
    expect(saved.statusCode).toBe(200);
    const asset = AssetDetail.parse(saved.json().asset);
    expect(asset.latest.views.map((v) => v.name)).toEqual([
      'Turnaround',
      'Bust',
      'Face',
      'Full sheet',
      'Hood down',
    ]);
  });

  it('Change look puts the views back on hold, and the switch turns holding off', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { id } = await startCharacter();
    await settleAll();
    let b = await getBuild(id);
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${id}/look`, {
          job_id: b.rounds[0]!.options[0]!.job_id,
        })
      ).json(),
    );
    const firstJob = b.views[0]!.job_id;
    expect(b.views[0]!.status).toBe('waiting');

    // Back to the options before the views render: the waiting job is cancelled, views held.
    b = AssetBuild.parse((await inject('DELETE', `/api/asset-builds/${id}/look`)).json());
    expect(b.look).toBeNull();
    expect(b.views.map((v) => v.status)).toEqual(['held', 'held', 'held', 'held']);
    const old = Job.parse((await inject('GET', `/api/jobs/${firstJob}`)).json());
    expect(old.status).toBe('canceled');

    // Switched off: the usual views go, and approving a look makes none.
    b = AssetBuild.parse(
      (await inject('PATCH', `/api/asset-builds/${id}`, { hold_views: false })).json(),
    );
    expect(b.hold_views).toBe(false);
    expect(b.views).toEqual([]);
    expect((await counts()).held).toBe(0);
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${id}/look`, {
          job_id: b.rounds[0]!.options[1]!.job_id,
        })
      ).json(),
    );
    expect(b.views).toEqual([]);

    // A held view dropped from the Queue comes back when you add a note to it.
    b = AssetBuild.parse((await inject('DELETE', `/api/asset-builds/${id}/look`)).json());
    expect(b.views).toEqual([]);
    b = AssetBuild.parse(
      (await inject('PATCH', `/api/asset-builds/${id}`, { hold_views: true })).json(),
    );
    expect(b.views.map((v) => v.status)).toEqual(['held']);
    const cancel = await inject('POST', `/api/jobs/${b.views[0]!.job_id}/cancel`);
    expect(cancel.statusCode).toBe(200);
    b = await getBuild(id);
    expect(b.views.map((v) => v.status)).toEqual(['failed']);
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${id}/views/Full%20sheet/retry`, {
          note: 'Arms down',
        })
      ).json(),
    );
    expect(b.views.map((v) => v.status)).toEqual(['held']);
  });

  it('the builder can line up an extra view before a look is approved', async () => {
    let step = 0;
    const fake = fakeLlm((p) => {
      const last = JSON.stringify(p.messages.at(-1)!.content);
      if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Done.' }] };
      step++;
      return {
        content: [
          step === 1
            ? {
                type: 'tool_use',
                id: 'a',
                name: 'make_looks',
                input: { prompt: 'A boy', note: 'First' },
              }
            : {
                type: 'tool_use',
                id: 'b',
                name: 'add_view',
                input: { name: 'Hands', ask: 'a close-up of both hands' },
              },
        ],
      };
    });
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    const { id } = await startCharacter();
    await inject('POST', `/api/asset-builds/${id}/messages`, { text: 'Add a hands view too' });
    const b = await getBuild(id);
    expect(b.views.map((v) => [v.name, v.status])).toEqual([
      ['Turnaround', 'held'],
      ['Bust', 'held'],
      ['Face', 'held'],
      ['Full sheet', 'held'],
      ['Hands', 'held'],
    ]);
    // The builder is told what waits on hold.
    const sent = JSON.stringify(fake.requests.at(-2)!.messages.at(-1)!.content);
    expect(sent).toContain('Views on hold until a look is accepted: Turnaround, Bust');
  });
});

describe('redo a saved asset', () => {
  it('makes a new version from the current picture or from scratch; the project keeps v1', async () => {
    const fake = looksLlm('A teenage boy');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { pid, id } = await startCharacter();
    await settleAll();
    let b = await getBuild(id);
    await inject('POST', `/api/asset-builds/${id}/look`, {
      job_id: b.rounds[0]!.options[0]!.job_id,
    });
    await settleAll();
    await inject('POST', `/api/asset-builds/${id}/views/all/accept`);
    const asset = AssetDetail.parse(
      (await inject('POST', `/api/asset-builds/${id}/save`, { add_to_project: true })).json().asset,
    );

    for (const fromCurrent of [true, false]) {
      b = AssetBuild.parse(
        (
          await inject('POST', '/api/asset-builds', {
            hold_views: true,
            kind: 'character',
            project_id: pid,
            edit_asset_id: asset.id,
            edit_from_current: fromCurrent,
          })
        ).json(),
      );
      expect(b.edit_from_current).toBe(fromCurrent);
      expect(b.name).toBe('Kai');
      expect(b.chat[0]!.text).toContain(fromCurrent ? 'as it is now' : 'from scratch');
      await inject('POST', `/api/asset-builds/${b.id}/messages`, { text: 'Hood down' });
      await settleAll();
      b = await getBuild(b.id);
      expect(b.views.map((v) => [v.name, v.status])).toEqual([['Full sheet', 'held']]);
      await inject('POST', `/api/asset-builds/${b.id}/look`, {
        job_id: b.rounds[0]!.options[0]!.job_id,
      });
      await settleAll();
      // From the current picture, the sheet also gets it as the face reference; from scratch, not.
      const sheet = pod!.prompts.at(-1)!.graph;
      expect(sheet['39']).toBeDefined();
      if (fromCurrent) expect(sheet['8']).toBeDefined();
      else expect(sheet['8']).toBeUndefined();
      await inject('POST', `/api/asset-builds/${b.id}/views/all/accept`);
      const res = await inject('POST', `/api/asset-builds/${b.id}/save`, { add_to_project: true });
      expect(AssetDetail.parse(res.json().asset).current_version).toBe(fromCurrent ? 2 : 3);
    }

    const project = ProjectDetail.parse((await inject('GET', `/api/projects/${pid}`)).json());
    expect(project.assets.find((a) => a.asset_id === asset.id)!.version).toBe(1);
  });
});

describe('back to the standard views', () => {
  it('removes an extra view, and a reset drops extras and notes for the next look', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { id } = await startCharacter();
    await settleAll();
    const post = async (url: string, body?: unknown) =>
      AssetBuild.parse((await inject('POST', url, body)).json());
    const first = (await getBuild(id)).rounds[0]!.options[0]!.job_id;
    await post(`/api/asset-builds/${id}/look`, { job_id: first });
    for (const name of ['Hands', 'Hood down'])
      await post(`/api/asset-builds/${id}/views`, { name, ask: `a close-up: ${name}` });
    let b = await post(`/api/asset-builds/${id}/views/Bust/retry`, { note: 'Less smile' });
    expect(b.views.map((v) => v.name)).toEqual([
      'Turnaround',
      'Bust',
      'Face',
      'Full sheet',
      'Hands',
      'Hood down',
    ]);

    // One extra goes; its job is cancelled.
    const hands = b.views[4]!.job_id;
    b = AssetBuild.parse((await inject('DELETE', `/api/asset-builds/${id}/views/hands`)).json());
    expect(b.views.map((v) => v.name)).toEqual([
      'Turnaround',
      'Bust',
      'Face',
      'Full sheet',
      'Hood down',
    ]);
    expect(Job.parse((await inject('GET', `/api/jobs/${hands}`)).json()).status).toBe('canceled');

    // Pick a different look, standard views only: extras and notes go, standard views wait.
    b = AssetBuild.parse((await inject('DELETE', `/api/asset-builds/${id}/look`)).json());
    expect(b.views.map((v) => v.name)).toEqual([
      'Turnaround',
      'Bust',
      'Face',
      'Full sheet',
      'Hood down',
    ]);
    const before = new Set(b.views.map((v) => v.job_id));
    b = await post(`/api/asset-builds/${id}/views/reset`);
    expect(b.views.map((v) => [v.name, v.status, v.note, v.extra])).toEqual([
      ['Full sheet', 'held', '', false],
    ]);
    expect(b.views.some((v) => before.has(v.job_id))).toBe(false);
    expect((await counts()).held).toBe(1);

    // The next look makes just the full sheet, without the old note.
    const n = pod!.prompts.length;
    await post(`/api/asset-builds/${id}/look`, { job_id: b.rounds[0]!.options[1]!.job_id });
    await settleAll();
    const sent = pod!.prompts.slice(n).map((p) => JSON.stringify(p.graph));
    expect(sent).toHaveLength(1);
    expect(sent.some((g) => g.includes('Less smile'))).toBe(false);

    // With a look approved, a reset makes the standard views again from it.
    await post(`/api/asset-builds/${id}/views`, { name: 'Hands', ask: 'both hands' });
    b = await post(`/api/asset-builds/${id}/views/reset`);
    expect(b.views.map((v) => [v.name, v.status])).toEqual([['Full sheet', 'waiting']]);
  });
});

describe('retaking one sheet view', () => {
  it('keeps an accepted Turnaround when the Bust is made again', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { id } = await startCharacter();
    await settleAll();
    const post = async (url: string, body?: unknown) =>
      AssetBuild.parse((await inject('POST', url, body)).json());
    const first = (await getBuild(id)).rounds[0]!.options[0]!.job_id;
    await post(`/api/asset-builds/${id}/look`, { job_id: first });
    await settleAll();
    let b = await post(`/api/asset-builds/${id}/views/Turnaround/accept`);
    const turnaround = b.views[0]!;
    expect(turnaround.accepted).toBe(true);

    b = await post(`/api/asset-builds/${id}/views/Bust/retry`, { note: 'Closer on the eyes' });
    expect(b.views.map((v) => [v.name, v.accepted, v.status])).toEqual([
      ['Turnaround', true, 'ready'],
      ['Bust', false, 'waiting'],
      ['Face', false, 'ready'],
      ['Full sheet', false, 'ready'],
    ]);
    expect(b.views[0]!.job_id).toBe(turnaround.job_id);
    expect(b.views[0]!.url).toBe(turnaround.url);
    await settleAll();
    b = await post(`/api/asset-builds/${id}/views/all/accept`);
    expect(b.views.every((v) => v.accepted)).toBe(true);
    expect((await inject('POST', `/api/asset-builds/${id}/save`, {})).statusCode).toBe(200);
  });

  it('a different look makes every view again, each as its own job', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { id } = await startCharacter();
    await settleAll();
    const post = async (url: string, body?: unknown) =>
      AssetBuild.parse((await inject('POST', url, body)).json());
    const opts = (await getBuild(id)).rounds[0]!.options;
    await post(`/api/asset-builds/${id}/look`, { job_id: opts[0]!.job_id });
    await settleAll();
    await post(`/api/asset-builds/${id}/views/Turnaround/accept`);
    await post(`/api/asset-builds/${id}/views/Bust/retry`, { note: 'Closer' });
    let b = AssetBuild.parse((await inject('DELETE', `/api/asset-builds/${id}/look`)).json());
    expect(b.views.map((v) => v.status)).toEqual(['held', 'held', 'held', 'held']);
    expect(new Set(b.views.map((v) => v.job_id)).size).toBe(4);
    b = await post(`/api/asset-builds/${id}/look`, { job_id: opts[1]!.job_id });
    expect(b.views.map((v) => [v.status, v.accepted])).toEqual([
      ['waiting', false],
      ['waiting', false],
      ['waiting', false],
      ['waiting', false],
    ]);
  });
});

describe('a character gets its full sheet', () => {
  it('offers the other views as extras, and a reset goes back to the sheet', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { id } = await startCharacter('Kai', false);
    await settleAll();
    const post = async (url: string, body?: unknown) =>
      AssetBuild.parse((await inject('POST', url, body)).json());
    const first = (await getBuild(id)).rounds[0]!.options[0]!.job_id;
    let b = await post(`/api/asset-builds/${id}/look`, { job_id: first });
    expect(b.views.map((v) => v.name)).toEqual(['Full sheet']);
    expect(b.views_changed).toBe(false);
    expect(b.more_views).toEqual(['Turnaround', 'Bust', 'Face']);

    // One the workflow makes needs no camera words, and isn't an extra of your own.
    b = await post(`/api/asset-builds/${id}/views`, { name: 'bust' });
    expect(b.views.map((v) => [v.name, v.extra])).toEqual([
      ['Bust', false],
      ['Full sheet', false],
    ]);
    expect(b.more_views).toEqual(['Turnaround', 'Face']);
    expect(b.views_changed).toBe(true);
    // Any other view does.
    const vague = await inject('POST', `/api/asset-builds/${id}/views`, { name: 'Hands' });
    expect(vague.statusCode).toBe(400);
    b = await post(`/api/asset-builds/${id}/views/reset`);
    expect(b.views.map((v) => v.name)).toEqual(['Full sheet']);
    expect(b.views_changed).toBe(false);
  });

  it('can put a view that was corrected on the cover when it saves', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { pid, id } = await startCharacter('Kai', false);
    await settleAll();
    const first = (await getBuild(id)).rounds[0]!.options[0]!;
    await inject('POST', `/api/asset-builds/${id}/look`, { job_id: first.job_id });
    await settleAll();
    await inject('POST', `/api/asset-builds/${id}/views/Full%20sheet/retry`, { note: 'Add boots' });
    await settleAll();
    const b = AssetBuild.parse(
      (await inject('POST', `/api/asset-builds/${id}/views/all/accept`)).json(),
    );
    const save = (cover: string) =>
      inject('POST', `/api/asset-builds/${id}/save`, { add_to_project: true, cover });
    expect((await save('Side')).statusCode).toBe(404);
    const { latest } = AssetDetail.parse((await save('Full sheet')).json().asset);
    expect(latest).toMatchObject({ cover: 'Full sheet', url: b.views[0]!.url });
    // The accepted look stays as one of the other pictures.
    expect(latest.views.map((v) => [v.name, v.url])).toEqual([['Look', first.url]]);
    const project = ProjectDetail.parse((await inject('GET', `/api/projects/${pid}`)).json());
    expect(project.assets[0]!.url).toBe(b.views[0]!.url);
  });
});

describe('saving with fewer views', () => {
  it('takes the accepted views and leaves the rest out', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { id } = await startCharacter();
    await settleAll();
    const post = async (url: string, body?: unknown) =>
      AssetBuild.parse((await inject('POST', url, body)).json());
    const first = (await getBuild(id)).rounds[0]!.options[0]!.job_id;
    await post(`/api/asset-builds/${id}/look`, { job_id: first });
    await settleAll();
    let b = AssetBuild.parse((await inject('DELETE', `/api/asset-builds/${id}/views/Face`)).json());
    expect(b.views.map((v) => v.name)).toEqual(['Turnaround', 'Bust', 'Full sheet']);
    expect(b.views_changed).toBe(true);
    await post(`/api/asset-builds/${id}/views/Turnaround/accept`);
    // The Bust is being made again and the Full sheet isn't accepted: neither is saved.
    b = await post(`/api/asset-builds/${id}/views/Bust/retry`, { note: 'Closer' });
    const bust = b.views.find((v) => v.name === 'Bust')!.job_id;
    const saved = await inject('POST', `/api/asset-builds/${id}/save`, {});
    expect(saved.statusCode).toBe(200);
    const { latest } = AssetDetail.parse(saved.json().asset);
    expect(latest.views.map((v) => v.name)).toEqual(['Turnaround']);
    expect(Job.parse((await inject('GET', `/api/jobs/${bust}`)).json()).status).toBe('canceled');
  });
});

/** A studio from just before the given upgrade, to run that one on. */
function oldStudio(marker: string) {
  const at = MIGRATIONS.findIndex((m) => m.includes(marker));
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
  db.pragma('foreign_keys = OFF');
  const job = (id: string, status: string) => {
    const cols = db.pragma('table_info(jobs)') as {
      name: string;
      notnull: number;
      dflt_value: unknown;
    }[];
    const need = cols.filter((c) => c.notnull && c.dflt_value === null && c.name !== 'id');
    db.prepare(
      `INSERT INTO jobs (id, status${need
        .filter((c) => c.name !== 'status')
        .map((c) => `, ${c.name}`)
        .join('')}) VALUES (?, ?${need
        .filter((c) => c.name !== 'status')
        .map(() => ", '1'")
        .join('')})`,
    ).run(id, status);
  };
  return { db, job, upgrade: () => db.exec(MIGRATIONS[at]!) };
}

describe('no views unless asked for', () => {
  it('saves an accepted look at once, and makes a usual view when asked', async () => {
    const fake = looksLlm('A brick alley at night');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const post = async (url: string, body?: unknown) =>
      AssetBuild.parse((await inject('POST', url, body)).json());
    const start = async (kind: string, name: string) => {
      const { id } = await post('/api/asset-builds', { kind, name });
      await inject('POST', `/api/asset-builds/${id}/messages`, { text: name });
      await settleAll();
      return getBuild(id);
    };
    let kai = await start('character', 'Kai');
    expect([kai.hold_views, kai.views, kai.more_views.includes('Full sheet')]).toEqual([
      false,
      [],
      true,
    ]);
    const sent = pod!.prompts.length;
    kai = await post(`/api/asset-builds/${kai.id}/look`, {
      job_id: kai.rounds[0]!.options[0]!.job_id,
    });
    await settleAll();
    expect(kai.views).toEqual([]);
    expect(pod!.prompts).toHaveLength(sent);
    const saved = await inject('POST', `/api/asset-builds/${kai.id}/save`, {});
    expect(AssetDetail.parse(saved.json().asset).latest.views).toEqual([]);

    // One asked for before the look waits for it; one asked for after is made right away.
    let alley = await start('scene', 'Alley');
    alley = await post(`/api/asset-builds/${alley.id}/views`, { name: 'From above' });
    expect(alley.views.map((v) => [v.name, v.status])).toEqual([['From above', 'held']]);
    await post(`/api/asset-builds/${alley.id}/look`, {
      job_id: alley.rounds[0]!.options[0]!.job_id,
    });
    alley = await post(`/api/asset-builds/${alley.id}/views`, { name: 'Close detail' });
    expect(alley.more_views).toEqual(['Reverse angle', 'From the left']);
    await settleAll();
    alley = await getBuild(alley.id);
    expect(alley.views.map((v) => [v.name, v.status, v.extra])).toEqual([
      ['From above', 'ready', false],
      ['Close detail', 'ready', false],
    ]);
    expect(JSON.stringify(pod!.prompts.at(-1)!.graph)).toContain('one telling detail');

    // Going back to the options keeps what was asked for.
    alley = AssetBuild.parse((await inject('DELETE', `/api/asset-builds/${alley.id}/look`)).json());
    expect(alley.views.map((v) => v.status)).toEqual(['held', 'held']);
  });

  it('clears views older builds lined up without being asked', () => {
    const { db, job, upgrade } = oldStudio('CREATE TEMP TABLE unasked');
    const build = (id: string, kind: string, look: string | null, views: unknown[]) =>
      db
        .prepare(
          `INSERT INTO asset_builds (id, kind, look, views, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', '')`,
        )
        .run(id, kind, look, JSON.stringify(views));
    for (const id of ['a', 'b', 'c', 'd']) job(id, 'held');
    build('place', 'scene', null, [
      { name: 'From above', job_id: 'a', accepted: false },
      { name: 'Door', job_id: 'b', accepted: false, ask: 'the door' },
    ]);
    build('kai', 'character', null, [
      { name: 'Turnaround', job_id: 'c', accepted: false },
      { name: 'Full sheet', job_id: 'd', accepted: false, output: 'sheet' },
    ]);
    build('picked', 'prop', '{"job_id":"x","prompt":""}', [
      { name: 'Front', job_id: 'y', accepted: true },
    ]);
    upgrade();
    const rows = db.prepare('SELECT id, views, hold_views FROM asset_builds').all() as {
      id: string;
      views: string;
      hold_views: number;
    }[];
    expect(
      rows.map((r) => [r.id, JSON.parse(r.views).map((v: { name: string }) => v.name)]),
    ).toEqual([
      ['place', ['Door']],
      ['kai', ['Turnaround']],
      ['picked', ['Front']],
    ]);
    expect(rows.every((r) => r.hold_views === 0)).toBe(true);
    expect(db.prepare('SELECT id FROM jobs ORDER BY id').pluck().all()).toEqual(['b', 'c']);
  });

  it('drops the third and fourth options no pod has started, and keeps the rest', () => {
    const { db, job, upgrade } = oldStudio('CREATE TEMP TABLE spare');
    const build = (id: string, ids: string[], saved: string | null = null) =>
      db
        .prepare(
          `INSERT INTO asset_builds (id, kind, messages, log, rounds, views, saved_asset_id, created_at, updated_at)
           VALUES (?, 'prop', '[]', '[]', ?, '[]', ?, '', '')`,
        )
        .run(id, JSON.stringify([{ note: 'n', prompt: 'p', job_ids: ids }]), saved);
    for (const id of ['a1', 'a2', 'a3', 'a4', 'b4', 'c3']) job(id, 'queued');
    for (const id of ['b1', 'b2', 'b3']) job(id, 'succeeded');
    build('new', ['a1', 'a2', 'a3', 'a4']);
    build('begun', ['b1', 'b2', 'b3', 'b4']);
    build('saved', ['c1', 'c2', 'c3'], 'asset');
    upgrade();
    const rounds = db.prepare('SELECT rounds FROM asset_builds ORDER BY rowid').pluck().all();
    expect(rounds.map((r) => JSON.parse(r as string))).toEqual([
      [{ note: 'n', prompt: 'p', job_ids: ['a1', 'a2'] }],
      [{ note: 'n', prompt: 'p', job_ids: ['b1', 'b2', 'b3'] }],
      [{ note: 'n', prompt: 'p', job_ids: ['c1', 'c2', 'c3'] }],
    ]);
    expect(db.prepare('SELECT id FROM jobs ORDER BY id').pluck().all()).toEqual([
      'a1',
      'a2',
      'b1',
      'b2',
      'b3',
      'c3',
    ]);
  });
});

describe('the Full sheet view', () => {
  it('is only offered by a workflow that makes it', async () => {
    const fake = looksLlm('A teenage boy in a grey hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { id } = await startCharacter('Kai', false);
    await settleAll();
    let b = await getBuild(id);
    expect(b.views.map((v) => v.name)).toContain('Full sheet');

    // The Qwen sheet workflow, chosen while the views wait, has no Full sheet to make.
    const qwen = (await inject('GET', '/api/workflows'))
      .json()
      .find((f: { name: string }) => f.name === 'Character turnaround (Qwen-Image-Edit 2511)');
    await inject('PUT', '/api/workflow-defaults', {
      purpose: 'character_views',
      workflow_id: qwen.live.id,
    });
    const held = b.views.find((v) => v.name === 'Full sheet')!.job_id;
    await inject('POST', `/api/asset-builds/${id}/look`, {
      job_id: b.rounds[0]!.options[0]!.job_id,
    });
    await settleAll();
    b = await getBuild(id);
    expect(b.views.map((v) => [v.name, v.status])).toEqual([
      ['Turnaround', 'ready'],
      ['Bust', 'ready'],
      ['Face', 'ready'],
    ]);
    expect(b.views_changed).toBe(false);
    expect((await inject('GET', `/api/jobs/${held}`)).statusCode).toBe(404);
  });
});
