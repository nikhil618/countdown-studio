import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ChatHistory, ProjectDetail } from '@studio/shared';
import { changedLines } from '../src/llm/standing.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance;
afterEach(async () => app?.close());

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

const shot = (title: string) => ({ part: 'One', title, description: `${title}.`, duration_s: 6 });
const add = (id: string, titles: string[], more = {}) => ({
  content: [
    { type: 'tool_use', id, name: 'add_shots', input: { shots: titles.map(shot), ...more } },
  ],
});
const done = { content: [{ type: 'text', text: 'Done.' }] };
const STORY = 'Kai crosses the old city at night.';

async function setup(script: Parameters<typeof fakeLlm>[0]) {
  const fake = fakeLlm(script);
  app = await makeApp({}, { llm: () => fake.client });
  const { project } = ProjectDetail.parse(
    (
      await inject('POST', '/api/projects', { name: 'Film', pattern: 'takes', story: STORY })
    ).json(),
  );
  const say = (text: string, shot_id?: string) =>
    inject('POST', `/api/projects/${project.id}/chat/stream`, { text, shot_id });
  const detail = async () =>
    ProjectDetail.parse((await inject('GET', `/api/projects/${project.id}`)).json());
  return { fake, id: project.id, say, detail };
}

/** Every request starts with exactly what the one before it sent. */
function onlyGrows(requests: { system?: unknown; tools?: unknown; messages: unknown[] }[]) {
  for (const [i, r] of requests.entries()) {
    if (!i) continue;
    const before = requests[i - 1]!;
    expect(r.system).toBe(before.system);
    expect(r.tools).toEqual(before.tools);
    // A user message may gain parts at its end, never lose or change one.
    const flat = (m: unknown[]) =>
      (m as { role: string; content: unknown[] }[]).flatMap((x) =>
        x.content.map((b) => JSON.stringify([x.role, b])),
      );
    const old = flat(before.messages);
    expect(flat(r.messages).slice(0, old.length)).toEqual(old);
  }
}

describe('what a Director chat sends', () => {
  it('keeps what was sent and adds the shots that changed', async () => {
    const s = await setup((p, n) =>
      n === 0 ? add('a', ['Gate', 'Bridge']) : n === 2 ? add('b', ['Tower']) : done,
    );
    await s.say('Plan it');
    await s.say('One more', (await s.detail()).shots[0]!.id);
    await s.say('Thanks', (await s.detail()).shots[0]!.id);
    const { requests } = s.fake;
    expect(requests).toHaveLength(5);
    onlyGrows(requests);
    expect(requests[0]!.system).toContain(STORY);
    expect(requests[0]!.system).toContain('(no shots yet)');

    const last = (n: number) => JSON.stringify(requests[n]!.messages.at(-1)!.content);
    expect(last(1)).toContain('- S1-C1 Gate');
    expect(last(1)).toContain('- S1-C2 Bridge');
    // The shot on screen is news too, and their own words come last.
    expect(last(2)).toMatch(/What happens in the shot, now:\\nGate\..*One more"}\]$/);
    // Only the new shot, not the whole list again.
    expect(last(3)).toContain('only the lines that are new or changed:\\n- S1-C3 Tower');
    expect(last(3)).not.toContain('S1-C1 Gate');
    // Nothing changed, so nothing is added.
    expect(last(4)).not.toContain('[Studio update]');

    // The screen shows only what was said.
    const h = ChatHistory.parse((await inject('GET', `/api/projects/${s.id}/chat/history`)).json());
    expect(h.turns.map((t) => t.user)).toEqual(['Plan it', 'One more', 'Thanks']);
    expect(JSON.stringify(h)).not.toContain('Studio update');
  });

  it('gives every shot its new code when one goes in between', async () => {
    const s = await setup((p, n) =>
      n === 0
        ? add('a', ['Gate', 'Bridge'])
        : n === 1
          ? add('b', ['Alley'], { after: 'S1-C1' })
          : done,
    );
    await s.say('Plan it');
    const last = JSON.stringify(s.fake.requests[2]!.messages.at(-1)!.content);
    expect(last).not.toContain('S1-C1 Gate');
    for (const line of ['S1-C2 Alley', 'S1-C3 Bridge']) expect(last).toContain(line);
  });

  it('writes the instructions again after a new story or a fresh start', async () => {
    const s = await setup((p, n) => (n === 0 ? add('a', ['Gate']) : done));
    await s.say('Plan it');
    const { project } = await s.detail();
    const saved = await inject('PATCH', `/api/projects/${s.id}`, {
      expected_revision: (project as { revision?: number }).revision,
      story: 'Kai sails away.',
    });
    expect(saved.statusCode).toBe(200);
    await s.say('Read it again');
    const req = s.fake.requests.at(-1)!;
    expect(req.system).toContain('Kai sails away.');
    expect(req.system).not.toContain(STORY);
    expect(req.system).toContain('S1-C1 Gate');
    // The new instructions hold what the old update said.
    expect(JSON.stringify(req.messages)).not.toContain('[Studio update]');
    expect(JSON.stringify(req.messages)).toContain('Plan it');

    expect((await inject('POST', `/api/projects/${s.id}/chat/fresh`)).statusCode).toBe(200);
    await s.say('Hello');
    expect(s.fake.requests.at(-1)!.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
    ]);
  });
});

describe('changedLines', () => {
  const list = '- S1-C1 Gate (6s)\n- S1-C2 Bridge (6s)';
  it('names changed and added lines, and gives up on anything else', () => {
    expect(changedLines('shots.list', list, `${list}\n- S1-C3 Tower (6s)`)).toEqual([
      '- S1-C3 Tower (6s)',
    ]);
    expect(changedLines('shots.list', list, list.replace('Gate', 'Door'))).toEqual([
      '- S1-C1 Door (6s)',
    ]);
    expect(changedLines('shots.list', list, '- S1-C1 Gate (6s)')).toBeNull();
    expect(changedLines('shots.list', '(no shots yet)', list)).toBeNull();
    const cast = '- Kai (character): a boy';
    expect(changedLines('library.assets', cast, `${cast}\nin a red coat`)).toBeNull();
    expect(changedLines('library.assets', cast, `${cast}\n- Kai (voice)`)).toEqual([
      '- Kai (voice)',
    ]);
  });
});
