import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ChatHistory, ProjectDetail, SceneCard, ShotCard, ShotReady } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { BlobStore } from '../src/lib/blobs.js';
import { ensureBlob, importAsset } from '../src/store/library.js';
import { shotDtos } from '../src/store/shots.js';
import { SAMPLE_GRAPH } from './fake-comfy.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** Named after what it is, so the checks have nothing to say about it. */
const WRITTEN = {
  summary: '[reference generation] <Subject 1> stops at the grate.',
  retention: '<Subject 1>: fully_preserved - face and clothes.',
  description: `A photoreal film at night. [Shot 1] ${'Rain runs over the iron bars in the lamp light. '.repeat(13)}<Subject 1> walks in from the left and stops. The camera holds a static shot.`,
  soundscape: 'Rain on iron.',
  music: 'N/A',
};

/** Room for three pictures. */
const graph = { ...SAMPLE_GRAPH, 9: SAMPLE_GRAPH['6'], 10: SAMPLE_GRAPH['6'] };

type Steps = [string, unknown][];

/** A film with Kai, June and a street; the Director calls `steps` in order. */
async function studio(fits = true) {
  const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  const db = openDb(path.join(data, 'studio.db'));
  let steps: Steps = [];
  const fail = new Set<string>();
  const fake = fakeLlm((p) => {
    const sys = String(p.system);
    const say = (x: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(x) }] });
    const ask = JSON.stringify(p.messages.at(-1)!.content);
    if (sys.startsWith('You check location pictures'))
      return say({
        view: 'The wet street.',
        places: [{ number: 1, shows: 'A wet street.', fits, why: 'Same street.' }],
      });
    if (sys.startsWith('You plan how one scene')) {
      const codes = /Write shot cards for: ([^.]*)\./.exec(ask)?.[1]?.split(', ') ?? [];
      return say({
        scene: SceneCard.parse({ turn: 'The bag is gone' }),
        shots: codes.map((shot, i) => ({
          ...ShotCard.parse({ job: 'He stops', framing: i ? 'June on the left' : 'Kai, wide' }),
          ...{ shot, seconds: 5 },
        })),
        left_out: ['Kai says "Quick."'],
        clothes: [],
      });
    }
    if (p.output_config?.format) {
      for (const code of fail)
        if (ask.includes(`Write the prompt for ${code}`)) throw new Error('No answer');
      return say(WRITTEN);
    }
    const s = steps.shift();
    return {
      content: [
        s
          ? { type: 'tool_use', id: `t${fake.requests.length}`, name: s[0], input: s[1] }
          : { type: 'text', text: 'Done.' },
      ],
    };
  });
  app = await makeApp({ DATA_DIR: data }, { db, llm: () => fake.client });
  const call = (method: string, url: string, payload?: unknown) =>
    app!.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object });
  const id = ProjectDetail.parse((await call('POST', '/projects', { name: 'Ep-01' })).json())
    .project.id;
  const wf = (
    await call('POST', '/workflows', { name: 'H3', purpose: 'shot_video', graph })
  ).json();
  const pictures = ['6', '9', '10'].map((node_id) => ({ node_id, input: 'image' }));
  await call('PUT', `/workflows/${wf.id}/mapping`, { ...wf.mapping, pictures });
  await call('PUT', '/workflow-defaults', { purpose: 'shot_video', workflow_id: wf.id });
  const blobs = new BlobStore(path.join(data, 'blobs'));
  for (const [kind, name] of [
    ['scene', 'Rainy Street'],
    ['character', 'Kai'],
    ['character', 'June'],
  ] as const) {
    const put = await blobs.put(Readable.from([Buffer.from(name)]));
    const file = { mime: 'image/png', filename: `${name}.png`, sha256: put.sha256, bytes: 1 };
    ensureBlob(db, file);
    importAsset(db, { kind, name, notes: '', projectId: id, file });
  }
  const chat = async (next: Steps, own?: string) => {
    steps = next;
    const from = fake.requests.length;
    await call('POST', `/projects/${id}/chat/stream`, {
      text: 'Direct the scene',
      ...(own && { chat: 'shot', shot_id: own }),
    });
    const { turns } = ChatHistory.parse((await call('GET', `/projects/${id}/chat/history`)).json());
    const heard = fake.requests
      .slice(from)
      .filter((r) => !r.output_config?.format)
      .map((r) => JSON.stringify(r.messages.at(-1)!.content));
    return { turn: turns.at(-1)!, heard };
  };
  const shots = () => shotDtos(db, id);
  const ready = async () =>
    ShotReady.array().parse(
      (await call('GET', `/projects/${id}/ready?shots=${shots().map((s) => s.id)}`)).json(),
    );
  return { call, chat, shots, ready, fail, id, fake };
}
const two = {
  shots: ['The stop', 'The look'].map((title) => ({
    ...{ part: 'The Grate', title, description: `${title}.`, duration_s: 8, pictures: ['Kai'] },
  })),
};
const plan = (shot: string) => ({
  ...{ shot, action_in: 'on the street', camera_in: 'at the curb' },
  ...{ camera_sees: 'the wet street', place_name: 'Curb View' },
});
const both = ['S1-C1', 'S1-C2'];

it('directs a scene from its shots to prompts that wait for a yes, then says it is ready', async () => {
  const s = await studio();
  const { turn, heard } = await s.chat([
    ['add_shots', two],
    ['draft_cards', { part: 'the grate' }],
    ['prepare_shots', { shots: both.map(plan) }],
    ['write_prompts', { shots: both }],
    ['check_shots', { shots: both }],
  ]);
  expect(turn.steps.map((x) => x.ok)).toEqual([true, true, true, true, true]);
  expect(heard[2]).toContain('Kai says');
  // Its own new shots take the length their action needs, without asking.
  expect(s.shots().map((x) => x.duration_s)).toEqual([5, 5]);
  // The place that fits, and June, whom only the card has in the frame.
  expect(s.shots().map((x) => x.refs.map((r) => r.name))).toEqual([
    ['Kai', 'Rainy Street'],
    ['Kai', 'June', 'Rainy Street'],
  ]);
  expect(turn.proposals.map((p) => [p.shot_code, p.kind, p.status])).toEqual([
    ['S1-C1', 'set_prompt', 'pending'],
    ['S1-C2', 'set_prompt', 'pending'],
  ]);
  expect(turn.steps.at(-1)!.checked).toEqual(s.shots().map((x) => x.id));
  expect((await s.ready()).map((x) => x.state)).toEqual(['accept', 'accept']);

  for (const p of turn.proposals)
    await s.call('POST', `/projects/${s.id}/chat/proposals/${p.id}/accept`, {});
  expect((await s.ready()).map((x) => x.state)).toEqual(['ready', 'ready']);

  // Nothing was staged by the Director. Once it is, the list says so.
  await s.call('POST', `/projects/${s.id}/batch/stage`, { shot_ids: [s.shots()[0]!.id] });
  expect((await s.ready()).map((x) => x.state)).toEqual(['staged', 'ready']);

  // Prompts that are there are passed over.
  const calls = s.fake.requests.length;
  const again = await s.chat([['write_prompts', { shots: both }]]);
  expect(again.heard.at(-1)).toContain('S1-C2: has a prompt already.');
  expect(s.fake.requests.length - calls).toBe(2);
});

it('holds a prompt until the place is built, and asks before changing a shot that was there', async () => {
  const s = await studio(false);
  await s.call('POST', `/projects/${s.id}/shots`, {
    request_id: 'r1',
    shots: [{ part: 'The Grate', title: 'The stop', description: 'Kai stops.', duration_s: 9 }],
  });
  const { turn, heard } = await s.chat([
    ['draft_cards', { part: 'The Grate' }],
    ['prepare_shots', { shots: [plan('S1-C1')] }],
    ['write_prompts', { shots: ['S1-C1'] }],
  ]);
  expect(s.shots()[0]).toMatchObject({ duration_s: 9 });
  expect(turn.proposals).toMatchObject([
    { kind: 'revise_shot', before: { duration_s: 9 }, after: { duration_s: 5 } },
  ]);
  expect(turn.steps[1]!.needs).toMatchObject([{ name: 'Curb View', shots: ['S1-C1'] }]);
  expect(heard.at(-1)).toContain('not decided yet');
  expect(await s.ready()).toMatchObject([
    { state: 'accept', suggestions: [turn.proposals[0]!.id] },
  ]);

  await s.call('POST', `/projects/${s.id}/chat/proposals/${turn.proposals[0]!.id}/accept`, {});
  const next = await s.chat([['write_prompts', { shots: ['S1-C1'] }]]);
  expect(next.heard.at(-1)).toContain('has to be built first');
  expect(await s.ready()).toMatchObject([{ state: 'fix' }]);
});

it('keeps the other prompts when the model fails on one, and stops at a scene it cannot find', async () => {
  const s = await studio();
  s.fail.add('S1-C1');
  const { turn, heard } = await s.chat([
    ['add_shots', two],
    ['draft_cards', { part: 'The Bridge' }],
    ['prepare_shots', { shots: both.map(plan) }],
    ['write_prompts', { shots: both }],
  ]);
  expect(heard[2]).toContain('Scenes: The Grate');
  expect(turn.proposals.map((p) => p.shot_code)).toEqual(['S1-C2']);
  expect(heard.at(-1)).toContain('S1-C1: failed');
});

it("writes only its own card in a shot's chat, and leaves the scene card alone", async () => {
  const s = await studio();
  await s.chat([['add_shots', two]]);
  const [first] = s.shots();
  await s.chat([['draft_cards', {}]], first!.id);
  expect(s.shots().map((x) => !!x.card)).toEqual([true, false]);
  const { parts } = ProjectDetail.parse((await s.call('GET', `/projects/${s.id}`)).json());
  expect(parts[0]!.card).toBeNull();
  const tools = (s.fake.requests.at(-1)!.tools as { name: string }[]).map((t) => t.name);
  expect(tools).not.toContain('write_prompts');
});
