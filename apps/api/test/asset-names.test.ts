import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProjectDetail, type ChatStep, type ConversationList } from '@studio/shared';
import { fakeLlm, sse } from './fake-llm.js';
import { makeApp, multipart, png } from './helpers.js';

let app: FastifyInstance;
afterEach(async () => app?.close());

const inject = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method: method as 'GET', url, payload: payload as object });
  return { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
};
const bring = async (name: string, projectId?: string) =>
  (
    await app.inject({
      method: 'POST',
      url: '/api/library/import',
      ...multipart(
        { kind: 'character', name, ...(projectId && { project_id: projectId }) },
        { name: `${name}.png`, type: 'image/png', data: png(name.length) },
      ),
    })
  ).json().asset.id as string;
const project = async (name: string) =>
  ProjectDetail.parse((await inject('POST', '/api/projects', { name })).json()).project.id;
const load = async (id: string) =>
  ProjectDetail.parse((await inject('GET', `/api/projects/${id}`)).json());

const needs = (names: string[]) =>
  names.map((name) => ({ name, kind: 'character', description: 'Grey, clawed', shots: [] }));

describe('library assets under a project’s own name', () => {
  it('fills the Director’s request with an asset the library calls something else', async () => {
    let ask: { name: string; input: unknown } = {
      name: 'request_assets',
      input: { needs: needs(['Hunter creature']) },
    };
    const fake = fakeLlm((p) =>
      JSON.stringify(p.messages.at(-1)!.content).includes('tool_result')
        ? { content: [{ type: 'text', text: 'Done.' }] }
        : { content: [{ type: 'tool_use', id: `t${fake.requests.length}`, ...ask }] },
    );
    app = await makeApp({}, { llm: () => fake.client });
    const creature = await bring('The creature');
    const id = await project('Episode 1');
    const say = async () =>
      sse((await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'Go' })).body).find(
        (e) => e.type === 'step',
      )!.step as ChatStep;
    const waiting = async () =>
      ((await inject('GET', `/api/projects/${id}/conversations`)).json() as ConversationList)
        .conversations[0]!.status_text;

    expect((await say()).needs).toHaveLength(1);
    expect(await waiting()).toBe('Build Hunter creature first.');

    const put = await inject('PUT', `/api/projects/${id}/assets/${creature}`, {
      name: 'Hunter creature',
    });
    expect(put.status).toBe(200);
    expect(put.json()).toMatchObject([{ name: 'Hunter creature', also: ['The creature'] }]);
    expect(await waiting()).toBe('Nothing waiting on you.');
    // The library, and so every other project, keeps its name.
    expect((await inject('GET', `/api/library/character/${creature}`)).json().name).toBe(
      'The creature',
    );

    // The Director hears both names, can't ask for it again, and can use either.
    expect(await say()).toMatchObject({ ok: false });
    expect(JSON.stringify(fake.requests.at(-1)!.system)).toContain(
      'Hunter creature (character, also called The creature)',
    );
    ask = {
      name: 'add_shots',
      input: {
        shots: [
          {
            part: 'A',
            title: 'One',
            description: 'It waits.',
            duration_s: 5,
            pictures: ['Hunter creature'],
          },
          {
            part: 'A',
            title: 'Two',
            description: 'It leaps.',
            duration_s: 5,
            pictures: ['the creature'],
          },
        ],
      },
    };
    expect(await say()).toMatchObject({ ok: true });
    const { shots } = await load(id);
    expect(shots.map((s) => s.refs.map((r) => r.name))).toEqual([
      ['Hunter creature'],
      ['Hunter creature'],
    ]);
  });

  it('keeps the name and version that shots already use', async () => {
    app = await makeApp();
    const id = await project('Episode 1');
    const creature = await bring('The creature', id);
    const [shot] = (
      await inject('POST', `/api/projects/${id}/shots`, {
        request_id: 'r1',
        shots: [{ title: 'One' }],
      })
    ).json().shots;
    await inject('PUT', `/api/shots/${shot.id}/materials`, {
      expected_revision: shot.revision,
      refs: [{ asset_id: creature, role: 'picture' }],
    });
    await app.inject({
      method: 'POST',
      url: `/api/library/character/${creature}/versions`,
      ...multipart({}, { name: 'b.png', type: 'image/png', data: png(99) }),
    });
    await inject('PUT', `/api/projects/${id}/assets/${creature}`, { name: 'Hunter creature' });
    const d = await load(id);
    expect(d.assets).toMatchObject([
      { name: 'The creature', also: ['Hunter creature'], version: 1 },
    ]);
    expect(d.shots[0]!.refs[0]!.name).toBe('The creature');
  });

  it('refuses a name another asset in the project has', async () => {
    app = await makeApp();
    const id = await project('Episode 1');
    await bring('Kai', id);
    const other = await bring('Other boy');
    const r = await inject('PUT', `/api/projects/${id}/assets/${other}`, { name: 'kai' });
    expect(r.status).toBe(409);
    expect((await load(id)).assets).toHaveLength(1);
  });
});
