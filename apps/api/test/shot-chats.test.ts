import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ChatHistory, ProjectDetail, Shot } from '@studio/shared';
import { fakeLlm, sse } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance;
afterEach(async () => app?.close());

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });
const use = (name: string, input: unknown) => ({
  content: [{ type: 'tool_use', id: `t_${name}`, name, input }],
});
const say = (text: string) => ({ content: [{ type: 'text', text }] });

const STORY = 'STORY-TEXT: Kai loses the bag, then June finds the trunk.';

type Reply = ReturnType<typeof use> | ReturnType<typeof say>;
/** A project with four shots; the model answers with `reply`, given the last user message. */
async function studio(reply: (last: string) => Reply | Promise<Reply>) {
  const fake = fakeLlm((p) => reply(JSON.stringify(p.messages.at(-1)!.content)));
  app = await makeApp({}, { llm: () => fake.client });
  const id = ProjectDetail.parse(
    (await inject('POST', '/api/projects', { name: 'Countdown', story: STORY })).json(),
  ).project.id;
  const shots = Shot.array().parse(
    (
      await inject('POST', `/api/projects/${id}/shots`, {
        request_id: 'r',
        shots: ['Rain', 'Claw', 'Reach', 'Trunk'].map((title) => ({
          title,
          description: `${title} happens.`,
          duration_s: 6,
        })),
      })
    ).json().shots,
  );
  const base = `/api/projects/${id}/chat`;
  const q = (shot?: Shot) => (shot ? `?shot_id=${shot.id}` : '');
  return {
    fake,
    id,
    shots,
    base,
    tell: async (text: string, shot?: Shot, chat: 'film' | 'shot' = shot ? 'shot' : 'film') =>
      sse((await inject('POST', `${base}/stream`, { text, shot_id: shot?.id, chat })).body),
    history: async (shot?: Shot) =>
      ChatHistory.parse((await inject('GET', `${base}/history${q(shot)}`)).json()),
    fresh: async (shot?: Shot) => (await inject('POST', `${base}/fresh${q(shot)}`)).json(),
    sent: () => JSON.stringify(fake.requests.at(-1)),
  };
}

describe('shot chats', () => {
  it('deletes a shot with its own chat only, once the Director is done answering', async () => {
    let answer = () => {};
    let hold = false;
    const s = await studio(async () => {
      if (hold) await new Promise<void>((r) => (answer = r));
      return say('Noted.');
    });
    const [rain, claw] = s.shots as [Shot, Shot];
    const remove = (x: Shot) =>
      inject('DELETE', `/api/shots/${x.id}`, { expected_revision: x.revision });
    await s.tell('FILM-TALK', rain, 'film');
    await s.tell('RAIN-TALK', rain);
    await s.tell('CLAW-TALK', claw);

    hold = true;
    const film = s.tell('FILM-TALK again', rain, 'film');
    while (s.fake.requests.length < 4) await new Promise((r) => setTimeout(r, 5));
    const busy = await remove(rain);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().detail.code).toBe('CHAT_BUSY');
    answer();
    await film;

    expect((await remove(rain)).statusCode).toBe(204);
    expect((await s.history(claw)).turns.map((t) => t.user)).toEqual(['CLAW-TALK']);
    expect((await s.history()).turns.map((t) => t.user)).toEqual(['FILM-TALK', 'FILM-TALK again']);
    const list = (await inject('GET', `/api/projects/${s.id}/conversations`)).json();
    expect(list.conversations.map((c: { title: string }) => c.title).sort()).toEqual([
      'S1-C1 Claw',
      'Whole film',
    ]);
  });

  it('sends a shot chat only its own messages, its shot and the shots beside it', async () => {
    const s = await studio(() => say('Noted.'));
    await s.tell('FILM-TALK about everything');
    await s.tell('CLAW-TALK about the claw', s.shots[1]);
    await s.tell('RAIN-TALK first', s.shots[0]);
    await s.tell('RAIN-TALK second', s.shots[0]);

    const rain = s.sent();
    expect(rain).toContain('RAIN-TALK first');
    expect(rain).toContain('Rain happens.');
    expect(rain).toContain('S1-C2 Claw. Claw happens.');
    for (const other of ['FILM-TALK', 'CLAW-TALK', 'STORY-TEXT', 'Reach', 'Trunk', 'On screen'])
      expect(rain).not.toContain(other);
    const tools = s.fake.requests.at(-1)!.tools as { name: string }[];
    expect(tools.map((t) => t.name)).toContain('read_story');
    expect(tools.map((t) => t.name)).not.toContain('get_storyboard');

    // Storyboards are only offered once they are switched on.
    expect(rain).toContain('never offer one');

    // Whole film keeps the story and the storyboard, and hears nothing from the shots.
    await s.tell('FILM-TALK again', s.shots[0], 'film');
    const film = s.sent();
    for (const mine of ['FILM-TALK about', 'STORY-TEXT', 'S1-C4 Trunk', 'On screen: S1-C1'])
      expect(film).toContain(mine);
    expect(film).not.toContain('RAIN-TALK');
    expect(film).not.toContain('CLAW-TALK');

    expect((await s.history()).turns).toHaveLength(2);
    expect((await s.history(s.shots[0])).turns.map((t) => t.user)).toEqual([
      'RAIN-TALK first',
      'RAIN-TALK second',
    ]);
    expect((await s.history(s.shots[2])).turns).toEqual([]);

    await inject('PUT', '/api/director/model', { experimental: true });
    await s.tell('RAIN-TALK third', s.shots[0]);
    expect(s.sent()).not.toContain('never offer one');
  });

  it('changes only its own shot, and reports decisions to the chat that suggested', async () => {
    const revise = (shot: string) =>
      use('revise_shot', { shot, title: 'Storm', reason: 'Stronger' });
    const s = await studio((last) =>
      last.includes('tool_result')
        ? say('Done.')
        : last.includes('other')
          ? revise('S1-C2')
          : last.includes('mine')
            ? revise('S1-C1')
            : last.includes('add')
              ? use('add_shots', {
                  ...(last.includes('next') && { after: 'S1-C1', one_take: true }),
                  ...(last.includes('far') && { after: 'S1-C2' }),
                  shots: [{ title: 'More rain', description: 'It pours.', duration_s: 4 }],
                })
              : say('Noted.'),
    );
    await s.tell('change the other', s.shots[0]);
    expect(s.sent()).toContain('This chat only works on S1-C1');
    // It can add a shot beside its own, and nowhere else.
    await s.tell('add one', s.shots[0]);
    expect(s.sent()).toContain('name this shot in after or before');
    await s.tell('add one far off', s.shots[0]);
    expect(s.sent()).toContain('Tell the filmmaker to open the chat of S1-C2');
    await s.tell('add one next', s.shots[0]);
    const now = ProjectDetail.parse((await inject('GET', `/api/projects/${s.id}`)).json()).shots;
    expect(now.map((x) => x.title).slice(0, 3)).toEqual(['Rain', 'More rain', 'Claw']);
    expect(now[1]).toMatchObject({ join: { kind: 'continues', state: 'waiting' } });

    const events = await s.tell('change mine', s.shots[0]);
    const p = events.find((e) => e.type === 'proposal')!.proposal as { id: string };
    await inject('POST', `${s.base}/proposals/${p.id}/accept`);
    await s.tell('hello');
    expect(s.sent()).not.toContain('accepted your change');
    await s.tell('hello', s.shots[0]);
    expect(s.sent()).toContain('accepted your change to S1-C1');
    // It hears how the shot changed, after instructions that stay as they were.
    expect(s.sent()).toContain('The title of the shot, now:\\nStorm');
  });

  it('starts fresh: the messages stay on screen but the model stops seeing them', async () => {
    const s = await studio(() => say('Noted.'));
    const rain = s.shots[0]!;
    await s.tell('OLD-FILM');
    await s.tell('OLD-RAIN', rain);
    expect(await s.fresh(rain)).toEqual({ cleared: 1 });
    expect(await s.fresh(rain)).toEqual({ cleared: 0 });
    await s.tell('NEW-RAIN', rain);
    expect(s.sent()).toContain('NEW-RAIN');
    expect(s.sent()).not.toContain('OLD-RAIN');

    const h = await s.history(rain);
    expect(h.turns.map((t) => [t.user, t.compacted])).toEqual([
      ['OLD-RAIN', true],
      ['NEW-RAIN', false],
    ]);
    expect(h.fresh_after).toBe(h.turns[0]!.turn_id);
    expect(h.fresh_at! >= h.turns[0]!.created_at).toBe(true);
    // The other chat still remembers.
    await s.tell('more');
    expect(s.sent()).toContain('OLD-FILM');
    expect((await s.history()).fresh_after).toBeNull();
  });

  it('says which chat the Director is busy in', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await studio(async () => {
      await gate;
      return say('Noted.');
    });
    const rain = s.shots[0]!;
    const first = s.tell('one', rain);
    await new Promise((r) => setTimeout(r, 20));
    const film = await s.history();
    expect([film.running, film.busy_in]).toEqual([false, 'S1-C1']);
    expect((await inject('GET', `${s.base}/stream`)).statusCode).toBe(204);
    const mine = await s.history(rain);
    expect([mine.running, mine.busy_in]).toEqual([true, null]);
    release();
    await first;
  });

  it('refuses a shot chat with no shot, or one from another project', async () => {
    const s = await studio(() => say('Noted.'));
    expect((await inject('POST', `${s.base}/stream`, { text: 'x', chat: 'shot' })).statusCode).toBe(
      400,
    );
    const other = (await inject('POST', '/api/projects', { name: 'B' })).json().project.id;
    const r = await inject('GET', `/api/projects/${other}/chat/history?shot_id=${s.shots[0]!.id}`);
    expect(r.statusCode).toBe(404);
  });
});
