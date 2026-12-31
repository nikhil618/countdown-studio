import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetBuild, ConversationList, ProjectDetail, WorkflowDetail } from '@studio/shared';
import { fakeLlm } from './fake-llm.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance;
let pod: FakeComfy | undefined;
afterEach(async () => {
  await app?.close();
  await pod?.close();
  pod = undefined;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function settleAll() {
  for (let i = 0; i < 40; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  }
}

const list = async (pid: string) =>
  ConversationList.parse((await inject('GET', `/api/projects/${pid}/conversations`)).json());

describe('conversations', () => {
  it('lists builds and Director talk, with what each needs, and keeps star, tags and archive', async () => {
    const fake = fakeLlm((p) => {
      const last = JSON.stringify(p.messages.at(-1)!.content);
      if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Pick one.' }] };
      if (last.includes('raincoat'))
        return {
          content: [
            {
              type: 'tool_use',
              id: 'a',
              name: 'make_looks',
              input: { prompt: 'A boy in a yellow raincoat', note: 'First idea' },
            },
          ],
        };
      if (last.includes('Plan the shot'))
        return {
          content: [
            {
              type: 'tool_use',
              id: 'n1',
              name: 'request_assets',
              input: { needs: [{ name: 'Kai', kind: 'character', description: 'Teen' }] },
            },
          ],
        };
      return { content: [{ type: 'text', text: 'Noted.' }] };
    });
    app = await makeApp({}, { llm: () => fake.client });
    process.env.TEST_POD_PASSWORD = 'sesame';
    pod = await startFakeComfy({ password: 'sesame' });
    pod.ext = 'png';
    pod.pollsToFinish = 0;
    await inject('POST', '/api/pods', {
      name: 'Pod',
      url: pod.url,
      username: 'studio',
      password_env: 'TEST_POD_PASSWORD',
      max_concurrent: 4,
    });
    const wf = WorkflowDetail.parse(
      (
        await inject('POST', '/api/workflows', {
          name: 'Character',
          purpose: 'character',
          graph: SAMPLE_GRAPH,
        })
      ).json(),
    );
    await inject('PUT', '/api/workflow-defaults', { purpose: 'character', workflow_id: wf.id });
    const pid = ProjectDetail.parse(
      (await inject('POST', '/api/projects', { name: 'Countdown' })).json(),
    ).project.id;

    // A blank build changes kind in place and isn't listed: it's a blank page, not a chat.
    const blank = AssetBuild.parse(
      (
        await inject('POST', '/api/asset-builds', {
          hold_views: true,
          kind: 'character',
          project_id: pid,
        })
      ).json(),
    );
    const prop = AssetBuild.parse(
      (await inject('PATCH', `/api/asset-builds/${blank.id}`, { kind: 'prop' })).json(),
    );
    expect(prop.kind).toBe('prop');
    expect(prop.chat[0]!.text).toContain('Describe the prop');
    expect((await list(pid)).conversations).toEqual([]);

    const b = AssetBuild.parse(
      (
        await inject('POST', '/api/asset-builds', {
          hold_views: true,
          kind: 'character',
          name: 'Kai',
          project_id: pid,
        })
      ).json(),
    );
    await inject('POST', `/api/asset-builds/${b.id}/messages`, { text: 'A yellow raincoat' });
    // Once started, a build keeps its kind.
    const late = await inject('PATCH', `/api/asset-builds/${b.id}`, { kind: 'prop' });
    expect(late.json().detail.code).toBe('BUILD_STARTED');

    let l = await list(pid);
    expect(l.conversations).toHaveLength(1);
    expect(l.conversations[0]!.status).toMatch(/making|waiting/);
    expect(l.conversations[0]!.pending).toBe(4);

    await settleAll();
    l = await list(pid);
    const c = l.conversations[0]!;
    expect(c).toMatchObject({
      key: `build:${b.id}`,
      type: 'build',
      kind: 'character',
      title: 'Kai',
      status: 'needs_you',
      status_text: 'Pick one of 4 options.',
      pending: 0,
      done: 4,
      messages: 1,
    });
    expect(c.options).toHaveLength(4);
    expect(c.thumbs).toHaveLength(4);
    expect(l.needs_you).toBe(1);

    // Whole film and each shot's own chat are separate, each with what it needs.
    const shots = (
      await inject('POST', `/api/projects/${pid}/shots`, {
        request_id: 'r1',
        shots: [1, 2, 3].map((i) => ({ part: 'Part 1', title: `Shot ${i}`, description: 'x' })),
      })
    ).json().shots as { id: string }[];
    await inject('POST', `/api/projects/${pid}/chat/stream`, { text: 'Plan the shot' });
    for (const s of shots.slice(0, 2))
      await inject('POST', `/api/projects/${pid}/chat/stream`, {
        text: 'Hi',
        shot_id: s.id,
        chat: 'shot',
      });
    l = await list(pid);
    const ds = l.conversations.filter((x) => x.type === 'director');
    expect(ds.map((x) => [x.title, x.shot_id, x.messages, x.status]).sort()).toEqual([
      ['S1-C1 Shot 1', shots[0]!.id, 1, 'paused'],
      ['S1-C2 Shot 2', shots[1]!.id, 1, 'paused'],
      ['Whole film', null, 1, 'needs_you'],
    ]);
    const d = ds.find((x) => !x.shot_id)!;
    expect(d).toMatchObject({ key: `director:${pid}`, status_text: 'Build Kai first.' });
    expect(d.turn_id).toBeTruthy();

    // Deleting one shot's chat leaves the others.
    const one = encodeURIComponent(`director:${pid}:${shots[0]!.id}`);
    expect((await inject('DELETE', `/api/conversations/${one}`)).statusCode).toBe(200);
    l = await list(pid);
    expect(l.conversations.filter((x) => x.type === 'director')).toHaveLength(2);
    expect(
      (await inject('DELETE', `/api/conversations/director:${pid}:shot_nope`)).statusCode,
    ).toBe(400);
    expect(l.needs_you).toBe(2);

    // Star, tag and archive.
    const marked = await inject('PATCH', `/api/conversations/${encodeURIComponent(c.key)}`, {
      starred: true,
      tags: ['Hero', 'hero', 'kai'],
    });
    expect(marked.json()).toEqual({
      key: c.key,
      starred: true,
      tags: ['hero', 'kai'],
      archived: false,
    });
    await inject('PATCH', `/api/conversations/${encodeURIComponent(d.key)}`, { archived: true });
    l = await list(pid);
    expect(l.conversations.find((x) => x.key === c.key)).toMatchObject({
      starred: true,
      tags: ['hero', 'kai'],
    });
    expect(l.conversations.find((x) => x.key === d.key)!.archived).toBe(true);
    expect(l.needs_you).toBe(1);
    expect(l.tags).toEqual([
      { tag: 'hero', count: 1 },
      { tag: 'kai', count: 1 },
    ]);
    expect(
      (await inject('PATCH', '/api/conversations/build:nope', { starred: true })).statusCode,
    ).toBe(400);

    // Picking from the list is the builder's own accept: the build moves on to its views.
    await inject('POST', `/api/asset-builds/${b.id}/look`, { job_id: c.options[1]!.job_id });
    await settleAll();
    const after = (await list(pid)).conversations.find((x) => x.key === c.key)!;
    expect(after.status).toBe('needs_you');
    expect(after.status_text).toMatch(/^Accept \d+ views?\.$/);
    expect(after.thumbs).toHaveLength(1);

    // The builds that made an asset can be found from it.
    const builds = await inject('GET', `/api/asset-builds?project_id=${pid}&asset_id=nope`);
    expect(builds.json()).toEqual([]);

    // Deleting is for good: the build, its pictures and its marks go; the Director chat too.
    const jobsBefore = (await inject('GET', '/api/jobs')).json() as { id: string }[];
    const gone = await inject('DELETE', `/api/conversations/${encodeURIComponent(c.key)}`);
    expect(gone.statusCode).toBe(200);
    expect(gone.json().deleted).toBe(true);
    expect((await inject('GET', `/api/asset-builds/${b.id}`)).statusCode).toBe(404);
    const jobsAfter = (await inject('GET', '/api/jobs')).json() as { id: string }[];
    expect(jobsAfter.length).toBe(jobsBefore.length - gone.json().pictures);
    const delD = await inject('DELETE', `/api/conversations/${encodeURIComponent(d.key)}`);
    expect(delD.statusCode).toBe(200);
    l = await list(pid);
    expect(l.conversations.map((x) => x.title)).toEqual(['S1-C2 Shot 2']);
    expect(l.tags).toEqual([]);
    // The shots the Director talked about stay.
    const p2 = ProjectDetail.parse((await inject('GET', `/api/projects/${pid}`)).json());
    expect(p2.shots).toHaveLength(3);
    expect((await inject('DELETE', '/api/conversations/build:nope')).statusCode).toBe(400);
  });
});
