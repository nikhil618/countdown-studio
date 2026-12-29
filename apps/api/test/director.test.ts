import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ChatHistory, LlmDebugCall, ProjectDetail, Shot } from '@studio/shared';
import { buildMessages } from '../src/llm/director.js';
import { fakeLlm, sse } from './fake-llm.js';
import { makeApp, multipart, png } from './helpers.js';

let app: FastifyInstance;
afterEach(async () => app?.close());

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

/** What the model writes; the studio adds subject_definitions. */
const DESCRIPTION = [
  'The target video is a live-action cinematic film at night, with neon light, heavy rain and wet reflections in a cold blue and magenta palette.',
  '[Shot 1] A wide shot at street level frames a narrow city street slick with rain, neon signs glowing on both sides and puddles rippling across the asphalt.',
  'A lone runner in a dark rain jacket enters from the left edge of the frame at full sprint, feet splashing through the shallow puddles.',
  'The runner keeps a low, driving stride across the middle of the frame, arms pumping and breath clouding in the cold air.',
  'Rain streaks through the neon light in long silver lines, and the wet street mirrors every color behind the runner.',
  'Halfway across, the runner glances back over one shoulder without slowing, then faces forward again and pushes harder.',
  'The camera holds a static shot from the curb at hip height, so the runner crosses the whole frame from left to right while the street stays still.',
  'Steam drifts up from a grate in the lower right corner and catches the magenta light as the runner passes through the haze.',
  'The runner exits the right edge of the frame, and the shot holds on the empty street as the puddles settle and the rain keeps falling.',
  'Footsteps slap the wet asphalt in a fast rhythm and fade as the runner leaves, while the rain hisses on the street and drums on the awnings above.',
  'The neon signs buzz softly, a distant siren rises and falls far away, and water runs steadily from a broken gutter near the corner of the frame.',
  'The light, the rain and the wet reflections stay the same from the first frame to the last, and the street keeps its layout and colors for the whole take.',
].join(' ');
const SECTIONS = {
  summary: '[reference generation] A runner sprints across a rainy neon street at night.',
  retention: '',
  description: DESCRIPTION,
  soundscape: 'Footsteps and rain.',
  music: 'N/A',
};
const WRITTEN = { subjects: '', ...SECTIONS };

const toolUse = (id: string, name: string, input: unknown) => ({
  type: 'tool_use',
  id,
  name,
  input,
});
const lastUserText = (p: { messages: { role: string; content: unknown }[] }) =>
  JSON.stringify(p.messages.at(-1)!.content);

async function project() {
  const d = ProjectDetail.parse(
    (
      await inject('POST', '/api/projects', {
        name: 'Countdown',
        direction: 'Neon rain',
        pattern: 'takes',
      })
    ).json(),
  );
  return d.project.id;
}

describe('director', () => {
  it('plans shots, writes a prompt, proposes a change and hears the decision', async () => {
    const fake = fakeLlm((p) => {
      if (p.output_config?.format)
        return { content: [{ type: 'text', text: JSON.stringify(SECTIONS) }] };
      const last = lastUserText(p);
      if (last.includes('Plan the opening')) {
        return {
          content: [
            { type: 'text', text: 'Planning.' },
            toolUse('t1', 'add_shots', {
              shots: [
                { part: 'Opening', title: 'Kai runs', description: 'Kai runs.', duration_s: 6 },
                { part: 'Opening', title: 'Gate opens', description: 'A gate.', duration_s: 20 },
              ],
            }),
          ],
        };
      }
      if (last.includes('"t1"') && last.includes('Invalid input')) {
        return {
          content: [
            toolUse('t2', 'add_shots', {
              shots: [
                { part: 'Opening', title: 'Kai runs', description: 'Kai runs.', duration_s: 6 },
                { part: 'Opening', title: 'Gate opens', description: 'A gate.', duration_s: 8 },
              ],
            }),
          ],
        };
      }
      if (last.includes('"t2"'))
        return {
          content: [
            toolUse('t3a', 'plan_shot', {
              shot: 'S1-C1',
              action_in: 'the street',
              camera_in: 'the street, at eye level',
              camera_sees: 'wet road and shop fronts',
              place_name: 'Shop Street',
            }),
            toolUse('t3', 'write_prompt', { shot: 'S1-C1' }),
          ],
        };
      if (last.includes('"t3"')) {
        return {
          content: [
            toolUse('t4', 'revise_shot', {
              shot: 'S1-C1',
              description: 'Kai sprints through the rain.',
              reason: 'Stronger verb',
            }),
            toolUse('t5', 'write_prompt', { shot: 'S1-C1', notes: 'More rain' }),
          ],
        };
      }
      if (last.includes('"t4"')) return { content: [{ type: 'text', text: 'Two shots planned.' }] };
      return { content: [{ type: 'text', text: 'Noted.' }] };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();

    const res = await inject('POST', `/api/projects/${id}/chat/stream`, {
      text: 'Plan the opening',
    });
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = sse(res.body);
    expect(events[0]!.type).toBe('turn');
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      'Planning.',
      'Two shots planned.',
    ]);
    const steps = events
      .filter((e) => e.type === 'step')
      .map((e) => e.step as { label: string; ok: boolean });
    expect(steps.map((s) => s.ok)).toEqual([false, true, true, true, true, true]);
    expect(steps[1]!.label).toBe('Added 2 shots');
    expect(events.filter((e) => e.type === 'proposal')).toHaveLength(3);
    expect(events.at(-1)).toEqual({ type: 'done', note: null });

    // Director requests: thinking, effort, caching, fallbacks and tools.
    const first = fake.requests[0]!;
    expect(first.model).toBe('claude-opus-5-5');
    expect(first.thinking).toEqual({ type: 'adaptive' });
    expect(first.output_config).toEqual({ effort: 'high' });
    expect(first.cache_control).toEqual({ type: 'ephemeral' });
    expect(first.fallbacks).toBe('default');
    expect(first.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(first.system as string).toContain('You are the Director for Countdown');

    const detail = ProjectDetail.parse((await inject('GET', `/api/projects/${id}`)).json());
    expect(detail.shots.map((s) => s.code)).toEqual(['S1-C1', 'S1-C2']);
    const s1 = detail.shots[0]!;
    // Even a first prompt waits for the filmmaker.
    expect(s1.prompt_sections).toBeNull();
    expect(s1.description).toBe('Kai runs.');

    const h = ChatHistory.parse((await inject('GET', `/api/projects/${id}/chat/history`)).json());
    expect(h.turns).toHaveLength(1);
    const turn = h.turns[0]!;
    expect(turn.user).toBe('Plan the opening');
    expect(turn.reply).toBe('Planning.\n\nTwo shots planned.');
    expect(turn.steps.map((s) => s.label)).toEqual([
      'Tried add_shots',
      'Added 2 shots',
      'Planned where S1-C1 happens',
      'Suggested a first prompt for S1-C1',
      'Suggested a change to S1-C1',
      'Suggested a first prompt for S1-C1',
    ]);
    expect(turn.proposals.map((p) => p.kind)).toEqual(['set_prompt', 'revise_shot', 'set_prompt']);
    expect(h.tokens.input).toBeGreaterThan(0);

    const [first1, revise, prompt] = turn.proposals;
    const refusal = async () =>
      (await inject('GET', `/api/shots/${s1.id}/preflight`))
        .json()
        .problems.find((p: { code: string }) => p.code === 'NO_PROMPT')?.message;
    expect(await refusal()).toContain('waiting for your approval');
    const accept = (pid: string, prompt_sections: Record<string, string>) =>
      inject('POST', `/api/projects/${id}/chat/proposals/${pid}/accept`, { prompt_sections });
    // The filmmaker can change the words before accepting them, but not blank them.
    expect((await accept(first1!.id, { description: ' ' })).json().detail.code).toBe('BAD_EDIT');
    expect((await accept(revise!.id, { description: 'x' })).json().detail.code).toBe('BAD_EDIT');
    const mine = { ...WRITTEN, description: 'A boy sprints.' };
    const ok = await accept(first1!.id, mine);
    expect(Shot.parse(ok.json().shot).prompt_sections).toEqual(mine);
    expect(ok.json().proposal.after).toEqual({ prompt_sections: mine, edited: true });
    expect(await refusal()).toBeUndefined();
    // The other suggestion was made for a shot without a prompt, so it no longer waits.
    const left = ChatHistory.parse(
      (await inject('GET', `/api/projects/${id}/chat/history`)).json(),
    ).turns[0]!.proposals.find((p) => p.id === prompt!.id)!;
    expect(left.status).toBe('stale');
    const acc = await inject('POST', `/api/projects/${id}/chat/proposals/${revise!.id}/accept`);
    expect(acc.statusCode).toBe(200);
    expect(Shot.parse(acc.json().shot).description).toBe('Kai sprints through the rain.');
    // The prompt suggestion touches other fields, so it still applies.
    expect(
      (await inject('POST', `/api/projects/${id}/chat/proposals/${prompt!.id}/decline`)).statusCode,
    ).toBe(200);
    const again = await inject('POST', `/api/projects/${id}/chat/proposals/${prompt!.id}/accept`);
    expect(again.json().detail.code).toBe('PROPOSAL_DECIDED');

    // The next turn tells the Director what happened, and the on-screen shot.
    await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'Thanks', shot_id: s1.id });
    const req = fake.requests.at(-1)!;
    const said = lastUserText(req);
    expect(said).toContain('accepted your change to S1-C1');
    expect(said).toContain(`accepted your prompt for S1-C1 (${first1!.id}) with their own edits`);
    expect(said).toContain('kept their own over your prompt for S1-C1');
    expect(said).toContain('[On screen: S1-C1]');
    // History stays valid: user and assistant alternate.
    expect(req.messages.map((m) => m.role).join(',')).toMatch(/^user(,assistant,user)*$/);
  });

  it('saves a new prompt over the old one, and can go back', async () => {
    const written = { ...WRITTEN, description: 'Kai sprints.' };
    const fake = fakeLlm((p) => {
      if (p.output_config?.format)
        return { content: [{ type: 'text', text: JSON.stringify(written) }] };
      const last = lastUserText(p);
      if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Done.' }] };
      if (!last.includes('Write it again')) return { content: [{ type: 'text', text: 'Noted.' }] };
      return {
        content: [
          toolUse('p1', 'plan_shot', {
            shot: 'S1-C1',
            action_in: 'the street',
            camera_in: 'the street, at eye level',
            camera_sees: 'wet road and shop fronts',
            place_name: 'Shop Street',
          }),
          toolUse('p2', 'write_prompt', { shot: 'S1-C1' }),
        ],
      };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const made = Shot.parse(
      (
        await inject('POST', `/api/projects/${id}/shots`, {
          request_id: 'x',
          shots: [{ title: 'Kai runs', description: 'Kai runs.', duration_s: 6 }],
        })
      ).json().shots[0],
    );
    const old = { ...WRITTEN, description: 'Kai jogs.' };
    await inject('PATCH', `/api/shots/${made.id}`, {
      expected_revision: made.revision,
      prompt_sections: old,
    });
    const chat = `/api/projects/${id}/chat`;
    const write = async () => {
      await inject('POST', `${chat}/stream`, { text: 'Write it again' });
      const h = ChatHistory.parse((await inject('GET', `${chat}/history`)).json());
      return h.turns.at(-1)!;
    };
    const prompt = async () =>
      Shot.parse((await inject('GET', `/api/shots/${made.id}`)).json()).prompt_sections!
        .description;

    const turn = await write();
    expect(turn.steps.at(-1)!.label).toContain('Saved a new prompt for S1-C1');
    expect(turn.proposals[0]).toMatchObject({ status: 'accepted', after: { auto: true } });
    expect(await prompt()).toBe('Kai sprints.');

    const restore = () => inject('POST', `${chat}/proposals/${turn.proposals[0]!.id}/restore`);
    const back = await restore();
    expect(back.statusCode).toBe(200);
    expect(back.json().proposal.status).toBe('declined');
    expect(await prompt()).toBe('Kai jogs.');
    expect((await restore()).json().detail.code).toBe('NO_OLD_PROMPT');

    // The Director hears that it was undone, but not that its own save was accepted.
    await inject('POST', `${chat}/stream`, { text: 'Thanks' });
    const said = lastUserText(fake.requests.at(-1)!);
    expect(said).toContain('kept their own over your prompt for S1-C1');
    expect(said).not.toContain('accepted your prompt');

    // Words changed by hand afterwards are never thrown away.
    const again = await write();
    const now = Shot.parse((await inject('GET', `/api/shots/${made.id}`)).json());
    await inject('PATCH', `/api/shots/${made.id}`, {
      expected_revision: now.revision,
      prompt_sections: { ...now.prompt_sections, description: 'Mine.' },
    });
    const late = await inject('POST', `${chat}/proposals/${again.proposals[0]!.id}/restore`);
    expect(late.json().detail.code).toBe('SHOT_CHANGED');
    expect(await prompt()).toBe('Mine.');
  });

  it('asks the filmmaker to build what a shot needs', async () => {
    const fake = fakeLlm((p) =>
      lastUserText(p).includes('tool_result')
        ? { content: [{ type: 'text', text: 'Build **Kai** first.' }] }
        : {
            content: [
              toolUse('n1', 'request_assets', {
                needs: [
                  {
                    name: 'Kai',
                    kind: 'character',
                    description: 'Teen runner, red hoodie',
                    shots: ['S1-C1'],
                  },
                ],
              }),
            ],
          },
    );
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const events = sse(
      (await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'What does it need?' }))
        .body,
    );
    const step = events.find((e) => e.type === 'step')!.step as {
      ok: boolean;
      label: string;
      needs: { name: string }[];
    };
    expect(step.ok).toBe(true);
    expect(step.label).toBe('1 asset needs building first');
    expect(step.needs.map((n) => n.name)).toEqual(['Kai']);
    // The tool tells the model to wait, and the buttons survive a reload.
    expect(lastUserText(fake.requests.at(-1)!)).toContain('Asked the filmmaker to build Kai');
    const h = ChatHistory.parse((await inject('GET', `/api/projects/${id}/chat/history`)).json());
    expect(h.turns[0]!.steps[0]!.needs).toEqual([
      { name: 'Kai', kind: 'character', description: 'Teen runner, red hoodie', shots: ['S1-C1'] },
    ]);
  });

  it('keeps the exact prompts only while debug mode is on', async () => {
    const fake = fakeLlm((p) =>
      lastUserText(p).includes('tool_result')
        ? { content: [{ type: 'text', text: 'Done.' }] }
        : { content: [toolUse('g', 'get_storyboard', {})] },
    );
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const turnOf = async (text: string) =>
      sse((await inject('POST', `/api/projects/${id}/chat/stream`, { text })).body)[0]!
        .turn_id as string;

    const quiet = await turnOf('before');
    expect((await inject('GET', `/api/director/debug?turn_id=${quiet}`)).json()).toEqual([]);

    const on = await inject('PUT', '/api/director/model', { debug: true });
    expect(on.json().debug).toBe(true);
    const turn = await turnOf('Plan it');
    const calls = LlmDebugCall.array().parse(
      (await inject('GET', `/api/director/debug?turn_id=${turn}`)).json(),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]!.purpose).toBe('director');
    expect(calls[0]!.system).toContain('You are the Director for Countdown');
    expect(calls[0]!.messages.at(-1)).toEqual({ role: 'user', text: 'Plan it' });
    expect(calls[0]!.tools).toContain('request_assets');
    expect(calls[1]!.messages.at(-1)!.text).toContain('[tool result]');
    expect(calls[1]!.output).toBe('Done.');

    expect((await inject('DELETE', '/api/director/debug')).statusCode).toBe(204);
    expect((await inject('GET', '/api/director/debug')).json()).toEqual([]);
  });

  it('sends attached pictures and text files to the model', async () => {
    const fake = fakeLlm(() => ({ content: [{ type: 'text', text: 'Got them.' }] }));
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const up = async (name: string, type: string, data: Buffer) => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/attachments',
        ...multipart({}, { name, type, data }),
      });
      expect(r.statusCode).toBe(201);
      return r.json() as { sha256: string; name: string; mime: string; url: string };
    };
    const pic = await up('kai.png', 'image/png', png(7));
    // Browsers often send no type for Markdown; the extension decides.
    const notes = await up(
      'notes.md',
      'application/octet-stream',
      Buffer.from('# Kai\nRed hoodie'),
    );
    expect(notes.mime).toBe('text/markdown');
    const bad = await app.inject({
      method: 'POST',
      url: '/api/attachments',
      ...multipart({}, { name: 'a.exe', type: 'application/x-msdownload', data: Buffer.from('x') }),
    });
    expect(bad.statusCode).toBe(415);

    await inject('POST', `/api/projects/${id}/chat/stream`, {
      text: 'Use these',
      attachments: [pic, notes].map(({ sha256, name, mime }) => ({ sha256, name, mime })),
    });
    const sent = fake.requests[0]!.messages.at(-1)!.content as {
      type: string;
      text?: string;
      source?: { media_type: string; data: string };
    }[];
    expect(sent.map((b) => b.type)).toEqual(['text', 'text', 'image', 'text']);
    expect(sent[2]!.source!.media_type).toBe('image/png');
    expect(Buffer.from(sent[2]!.source!.data, 'base64').equals(png(7))).toBe(true);
    expect(sent[3]!.text).toContain('Red hoodie');

    // The chat keeps only a reference, and shows the files with the message.
    const h = ChatHistory.parse((await inject('GET', `/api/projects/${id}/chat/history`)).json());
    expect(h.turns[0]!.user).toBe('Use these');
    expect(h.turns[0]!.attachments.map((a) => a.name)).toEqual(['kai.png', 'notes.md']);
  });

  it('streams every event over a real connection', async () => {
    const fake = fakeLlm(async (p) => {
      await new Promise((r) => setTimeout(r, 30));
      return lastUserText(p).includes('tool_result')
        ? { content: [{ type: 'text', text: 'Done.' }] }
        : { content: [toolUse('a', 'get_storyboard', {})] };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`${url}/api/projects/${id}/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    const events = sse(await res.text());
    expect(events.map((e) => e.type)).toEqual(['turn', 'step', 'text', 'done']);
  });

  it('marks a stale proposal when the shot changed', async () => {
    const fake = fakeLlm((p) =>
      lastUserText(p).includes('tighten')
        ? {
            content: [
              toolUse('a', 'revise_shot', { shot: 'S1-C1', title: 'Run', reason: 'Short' }),
            ],
          }
        : { content: [{ type: 'text', text: 'Done.' }] },
    );
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const shot = Shot.parse(
      (
        await inject('POST', `/api/projects/${id}/shots`, {
          request_id: 'x',
          shots: [{ title: 'Kai runs', duration_s: 6 }],
        })
      ).json().shots[0],
    );
    await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'tighten it' });
    const h = ChatHistory.parse((await inject('GET', `/api/projects/${id}/chat/history`)).json());
    const p = h.turns[0]!.proposals[0]!;
    await inject('PATCH', `/api/shots/${shot.id}`, {
      expected_revision: shot.revision,
      title: 'Mine',
    });
    const r = await inject('POST', `/api/projects/${id}/chat/proposals/${p.id}/accept`);
    expect(r.statusCode).toBe(409);
    expect(r.json().detail.code).toBe('SHOT_CHANGED');
  });

  it('refuses a second message while a turn runs, and can stop it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake = fakeLlm(async () => {
      await gate;
      return { content: [toolUse('a', 'get_storyboard', {})] };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const first = inject('POST', `/api/projects/${id}/chat/stream`, { text: 'one' });
    await new Promise((r) => setTimeout(r, 20));
    const busy = await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'two' });
    expect(busy.json().detail.code).toBe('CHAT_BUSY');
    expect((await inject('POST', `/api/projects/${id}/chat/cancel`)).json()).toEqual({
      running: true,
    });
    release();
    const events = sse((await first).body);
    expect(events.at(-1)).toEqual({ type: 'done', note: 'Stopped.' });
    const h = ChatHistory.parse((await inject('GET', `/api/projects/${id}/chat/history`)).json());
    expect(h.running).toBe(false);
    expect(h.turns[0]!.note).toBe('Stopped.');
  });

  it('leaves a declined exchange out of later requests, and compacts', async () => {
    const fake = fakeLlm((p, n) => {
      if (lastUserText(p).includes('bad')) return { content: [], stop_reason: 'refusal' };
      if ((p.system as string).startsWith('Summarize'))
        return { content: [{ type: 'text', text: 'They said hi.' }] };
      return { content: [{ type: 'text', text: `ok ${n}` }] };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const r = sse((await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'bad' })).body);
    expect(r.at(-1)).toEqual({ type: 'done', note: 'The model declined this request.' });
    await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'hi' });
    expect(JSON.stringify(fake.requests.at(-1)!.messages)).not.toContain('bad');

    await inject('POST', '/api/prompts/compaction/versions', {
      text: 'Summarize {{chat.history}}',
    });
    const c = await inject('POST', `/api/projects/${id}/chat/compact`);
    expect(c.json()).toEqual({ compacted: 2 });
    await inject('POST', `/api/projects/${id}/chat/stream`, { text: 'next' });
    const msgs = fake.requests.at(-1)!.messages;
    expect(msgs).toHaveLength(1);
    expect(JSON.stringify(msgs[0]!.content)).toContain('They said hi.');
    const h = ChatHistory.parse((await inject('GET', `/api/projects/${id}/chat/history`)).json());
    expect(h.turns.map((t) => t.compacted)).toEqual([true, true, false]);
  });

  it('gives an unanswered tool call a result when building history', () => {
    const row = (role: string, content: unknown[], archived = false) => ({
      id: 0,
      projectId: 'p',
      turnId: 't',
      role,
      content,
      shotId: null,
      chatShotId: null,
      archived,
      createdAt: '',
    });
    const msgs = buildMessages([
      row('user', [{ type: 'text', text: 'go' }]),
      row('assistant', [{ type: 'tool_use', id: 'x', name: 'get_storyboard', input: {} }]),
      row('note', [{ type: 'text', text: 'Stopped.' }]),
      row('user', [{ type: 'text', text: 'again' }]),
    ]);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const c = msgs[2]!.content as { type: string }[];
    expect(c.map((b) => b.type)).toEqual(['tool_result', 'text']);
  });
});

describe('model jobs', () => {
  it('analyzes the story, assists a shot and writes a prompt', async () => {
    const fake = fakeLlm((p) => {
      const sys = p.system as string;
      if (sys.startsWith('Read this story'))
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                parts: [{ title: 'Opening', summary: 'Kai wakes.' }],
                needs: [
                  { name: 'Kai', kind: 'character', library_name: null, description: 'A boy.' },
                ],
              }),
            },
          ],
        };
      if (sys.startsWith('Change shot'))
        return {
          content: [{ type: 'text', text: JSON.stringify({ description: 'Kai sprints.' }) }],
        };
      if (sys.startsWith('You write MiniMax'))
        return { content: [{ type: 'text', text: JSON.stringify(SECTIONS) }] };
      return { content: [], stop_reason: 'refusal' };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const a = await inject('POST', `/api/projects/${id}/story-analysis`);
    expect(a.json().needs[0].name).toBe('Kai');
    const shot = Shot.parse(
      (
        await inject('POST', `/api/projects/${id}/shots`, {
          request_id: 'x',
          shots: [{ title: 'Kai runs', duration_s: 6 }],
        })
      ).json().shots[0],
    );
    const as = await inject('POST', `/api/shots/${shot.id}/assist`, { request: 'faster' });
    expect(as.json()).toEqual({ description: 'Kai sprints.' });
    expect(fake.requests[1]!.system).toContain('Asked: faster');
    const w = await inject('POST', `/api/shots/${shot.id}/write-prompt`, {});
    expect(w.json().prompt_sections).toEqual(WRITTEN);
    expect(w.json().rewritten).toBe(false);
    expect(w.json().chars).toBeGreaterThan(50);

    await inject('PUT', '/api/director/model', { small_model: 'claude-haiku-5-5' });
    await inject('POST', `/api/shots/${shot.id}/assist`, { request: 'x' });
    const last = fake.requests.at(-1)!;
    expect(last.model).toBe('claude-haiku-5-5');
    expect(last.fallbacks).toBeUndefined();
  });

  it("gives the writer H3's rules, and the prompt as it is now for a change", async () => {
    const fake = fakeLlm(() => ({ content: [{ type: 'text', text: JSON.stringify(SECTIONS) }] }));
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const shot = Shot.parse(
      (
        await inject('POST', `/api/projects/${id}/shots`, {
          request_id: 'x',
          shots: [{ title: 'Kai runs', duration_s: 6 }],
        })
      ).json().shots[0],
    );
    await inject('POST', `/api/shots/${shot.id}/write-prompt`, {});
    const fresh = fake.requests[0]!;
    expect(fresh.system).toContain('non_diegetic_music');
    expect(fresh.system).toContain('pushes in with small amplitude at slow speed');
    expect(JSON.stringify(fresh.messages)).not.toContain('The prompt now');
    const saved = await inject('PATCH', `/api/shots/${shot.id}`, {
      expected_revision: shot.revision,
      prompt_sections: WRITTEN,
    });
    expect(saved.statusCode).toBe(200);
    await inject('POST', `/api/shots/${shot.id}/write-prompt`, { notes: 'No music' });
    const change = JSON.stringify(fake.requests[1]!.messages);
    expect(change).toContain('Keep every other part word for word');
    expect(change).toContain('No music');
    expect(change).toContain('non_diegetic_music:');
    expect(change).toContain('A lone runner in a dark rain jacket');
  });

  it('writes a prompt again once when the first try breaks the prompt guide', async () => {
    const bad = { ...SECTIONS, description: 'Camera: he runs past the buildings.' };
    const fake = fakeLlm((p, n) => {
      if ((p.system as string).startsWith('You write MiniMax'))
        return {
          content: [{ type: 'text', text: JSON.stringify(n === 0 ? bad : SECTIONS) }],
        };
      return { content: [], stop_reason: 'refusal' };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const shot = Shot.parse(
      (
        await inject('POST', `/api/projects/${id}/shots`, {
          request_id: 'x',
          shots: [{ title: 'Kai runs', duration_s: 6 }],
        })
      ).json().shots[0],
    );
    const w = (await inject('POST', `/api/shots/${shot.id}/write-prompt`, {})).json();
    expect(w.rewritten).toBe(true);
    expect(w.prompt_sections).toEqual(WRITTEN);
    expect(w.warnings).toEqual([]);
    expect(fake.requests).toHaveLength(2);
    const retry = JSON.stringify(fake.requests[1]!.messages);
    expect(retry).toContain("breaks the studio's prompt guide");
    expect(retry).toContain('A colon in the action');
    expect(retry).toContain('[Shot 1]');
  });

  it('keeps the first try when the rewrite breaks more', async () => {
    const first = { ...SECTIONS, music: '' };
    const worse = { ...SECTIONS, music: '', description: 'Camera: he runs past the buildings.' };
    const fake = fakeLlm((_p, n) => ({
      content: [{ type: 'text', text: JSON.stringify(n === 0 ? first : worse) }],
    }));
    app = await makeApp({}, { llm: () => fake.client });
    const id = await project();
    const made = await inject('POST', `/api/projects/${id}/shots`, {
      request_id: 'x',
      shots: [{ title: 'Kai runs', duration_s: 6 }],
    });
    const w = (
      await inject('POST', `/api/shots/${made.json().shots[0].id}/write-prompt`, {})
    ).json();
    expect(fake.requests).toHaveLength(2);
    expect(w.prompt_sections.description).toBe(SECTIONS.description);
  });

  it('reports a missing key without calling out', async () => {
    app = await makeApp();
    const id = await project();
    const r = await inject('POST', `/api/projects/${id}/story-analysis`);
    expect(r.statusCode).toBe(502);
    expect(r.json().detail.message).toContain('ANTHROPIC_API_KEY is not set');
  });
});
