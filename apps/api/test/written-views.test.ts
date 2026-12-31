import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetBuild } from '@studio/shared';
import { releaseViews } from '../src/llm/builder.js';
import { openDb } from '../src/db/index.js';
import { fakeLlm } from './fake-llm.js';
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
const getBuild = async (id: string) =>
  AssetBuild.parse((await inject('GET', `/api/asset-builds/${id}`)).json());
const statuses = (b: AssetBuild) => b.views.map((v) => v.status);

async function settleAll() {
  for (let i = 0; i < 40; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  }
}

type Reply = Awaited<ReturnType<Parameters<typeof fakeLlm>[0]>>;

/** A corridor with its looks made. `write` answers the call that writes the views. */
async function corridor(write: (ask: string) => Reply | Promise<Reply>) {
  const fake = fakeLlm((p) => {
    const last = JSON.stringify(p.messages.at(-1)!.content);
    if (last.includes('Write these views')) return write(last);
    if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Pick one.' }] };
    const input = { prompt: 'A lab corridor, window on the left', note: 'First' };
    return { content: [{ type: 'tool_use', id: 'a', name: 'make_looks', input }] };
  });
  // One database for the app and the test, so a restart can be played.
  const db = openDb(':memory:');
  app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client, db });
  process.env.TEST_POD_PASSWORD = 'sesame';
  pod = await startFakeComfy({ password: 'sesame' });
  pod.ext = 'png';
  pod.pollsToFinish = 0;
  pod.classes = readdirSync(BUILTINS)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) =>
      Object.values(
        JSON.parse(readFileSync(path.join(BUILTINS, f), 'utf8')).graph as Record<
          string,
          { class_type: string }
        >,
      ).map((n) => n.class_type),
    );
  pod.pngFor = (f) => Buffer.from(`png ${f}`);
  await inject('POST', '/api/pods', {
    name: 'Pod',
    url: pod.url,
    username: 'studio',
    password_env: 'TEST_POD_PASSWORD',
    max_concurrent: 4,
  });
  const { id } = (
    await inject('POST', '/api/asset-builds', {
      hold_views: true,
      kind: 'scene',
      name: 'Lab Corridor',
    })
  ).json() as { id: string };
  await inject('POST', `/api/asset-builds/${id}/messages`, { text: 'Make it' });
  await settleAll();
  const b = await getBuild(id);
  const approve = async () =>
    AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${id}/look`, {
          job_id: b.rounds[0]!.options[0]!.job_id,
        })
      ).json(),
    );
  return { id, db, fake, approve, before: pod.prompts.length };
}

const answer = (views: { name: string; shows: string }[]): Reply => ({
  content: [{ type: 'text', text: JSON.stringify({ layout: 'Window left.', views }) }],
});
const BOTH = [
  { name: 'Reverse angle', shows: 'the camera now stands by the doors, window on the right.' },
  { name: 'From the left', shows: 'the camera now stands at the window, plain wall ahead.' },
];
const sent = (from: number) =>
  pod!.prompts.slice(from).map((p) => String(p.graph['8']!.inputs.string_b));

describe('views of a place the model writes first', () => {
  it('wait on hold for their words, then go to the pod with them', async () => {
    let done!: () => void;
    const gate = new Promise<void>((r) => (done = r));
    const t = await corridor(async () => {
      await gate;
      return answer(BOTH);
    });
    let b = await t.approve();
    expect(statuses(b)).toEqual(['held', 'held', 'waiting', 'waiting']);
    expect(b.views[0]!.waiting_for).toContain('working out');
    await settleAll();
    // The other two don't wait for them.
    expect(sent(t.before)).toHaveLength(2);
    done();
    await vi.waitFor(async () => expect(statuses(await getBuild(t.id))).not.toContain('held'));
    await settleAll();
    b = await getBuild(t.id);
    expect(statuses(b)).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(sent(t.before)).toEqual(
      expect.arrayContaining([
        'New camera position: the camera now stands by the doors, window on the right.',
        'New camera position: the camera now stands at the window, plain wall ahead.',
      ]),
    );
    // The model saw the approved picture and the words it was made from.
    const ask = JSON.stringify(t.fake.requests.at(-1)!.messages);
    expect(ask).toContain('"type":"image"');
    expect(ask).toContain('window on the left');
  });

  it('go with general words when the model fails', async () => {
    const t = await corridor(() => {
      throw new Error('no picture input');
    });
    await t.approve();
    await vi.waitFor(async () => expect(statuses(await getBuild(t.id))).not.toContain('held'));
    await settleAll();
    expect(sent(t.before).some((s) => s.includes('at the far end of the place'))).toBe(true);
    expect(statuses(await getBuild(t.id))).toEqual(['ready', 'ready', 'ready', 'ready']);
  });

  it('are written again, with the note, on a remake', async () => {
    const asks: string[] = [];
    const t = await corridor((ask) => {
      asks.push(ask);
      return answer(BOTH);
    });
    await t.approve();
    await vi.waitFor(async () => expect(statuses(await getBuild(t.id))).not.toContain('held'));
    await settleAll();
    const n = pod!.prompts.length;
    await inject('POST', `/api/asset-builds/${t.id}/views/Reverse%20angle/retry`, {
      note: 'Show the exit',
    });
    await vi.waitFor(async () => expect(statuses(await getBuild(t.id))).not.toContain('held'));
    await settleAll();
    expect(asks).toHaveLength(2);
    expect(asks[1]).toContain('Show the exit');
    expect(asks[1]).not.toContain('From the left');
    expect(sent(n)).toEqual([
      'New camera position: the camera now stands by the doors, window on the right. Show the exit',
    ]);
  });

  it('dropped or cut off meanwhile are not lost and not sent by mistake', async () => {
    let done!: () => void;
    const gate = new Promise<void>((r) => (done = r));
    const t = await corridor(async () => {
      await gate;
      return answer(BOTH);
    });
    await t.approve();
    await inject('DELETE', `/api/asset-builds/${t.id}/views/From%20the%20left`);
    // What a restart does: the view that was waiting for its words goes without them.
    releaseViews(t.db);
    expect(statuses(await getBuild(t.id))).not.toContain('held');
    done();
    await settleAll();
    const all = sent(t.before);
    expect(all).toHaveLength(3);
    expect(all.some((s) => s.includes('stands at the window'))).toBe(false);
  });
});
