import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProjectDetail, SceneCard, ShotCard, type Shot } from '@studio/shared';
import { fakeLlm } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance;
let llm: ReturnType<typeof fakeLlm>;
let pid: string;
/** What the model answers next, and what happens while it writes. */
let answer: unknown;
let meanwhile: (() => Promise<unknown>) | undefined;

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object });
const film = async () => ProjectDetail.parse((await inject('GET', `/projects/${pid}`)).json());
const shotCard = (o: Partial<ShotCard> = {}) => ShotCard.parse(o);
const sceneCard = (o: Partial<SceneCard> = {}) => SceneCard.parse(o);
const patch = async (s: Shot, body: object) => {
  const r = await inject('PATCH', `/shots/${s.id}`, { expected_revision: s.revision, ...body });
  expect(r.statusCode).toBe(200);
  return r.json() as Shot;
};
const draft = (replace = false, part = 'Gran') =>
  inject('POST', `/projects/${pid}/draft-cards`, { part, replace });
const asked = (n = -1) => JSON.stringify(llm.requests.at(n)!.messages);

beforeEach(async () => {
  meanwhile = undefined;
  llm = fakeLlm(async () => {
    await meanwhile?.();
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  });
  app = await makeApp({}, { llm: () => llm.client });
  pid = ProjectDetail.parse(
    (await inject('POST', '/projects', { name: 'Ep-01', pattern: 'takes' })).json(),
  ).project.id;
  await inject('POST', `/projects/${pid}/shots`, {
    request_id: 'r1',
    shots: [
      { part: 'Sewer', title: 'Out', description: 'Kai climbs out.' },
      { part: 'Gran', title: 'Home', description: 'Kai comes in.' },
      { part: 'Gran', title: 'The scan', description: 'June lifts the bottle.' },
    ],
  });
  answer = {
    scene: sceneCard({ turn: 'He learns she hides something', ends: 'Kai crouched' }),
    shots: [
      { shot: 'S2-C1', seconds: 9, ...shotCard({ job: 'He hides the light' }) },
      { shot: 'S2-C2', seconds: 5, ...shotCard({ job: 'She knows', framing: 'Medium close-up' }) },
      { shot: 'S9-C9', seconds: 5, ...shotCard({ job: 'No such shot' }) },
    ],
    left_out: ['"It broke," he says.', ' '],
    clothes: [],
  };
});
afterEach(() => app.close());

describe('cards', () => {
  it('drafts a scene, then only what is missing, then all of it again', async () => {
    const r = await draft();
    expect(r.json()).toEqual({
      shots: ['S2-C1', 'S2-C2'],
      scene: true,
      left_out: ['"It broke," he says.'],
      lengths: [{ shot: 'S2-C1', seconds: 9 }],
      clothes: [],
    });
    expect(asked()).toContain('Just before it: S1-C1');
    let d = await film();
    expect(d.parts.map((p) => p.card?.turn)).toEqual([undefined, 'He learns she hides something']);
    expect(d.shots.map((s) => s.card?.job)).toEqual([undefined, 'He hides the light', 'She knows']);

    // Nothing missing: the model isn't asked.
    expect((await draft()).json()).toEqual({
      shots: [],
      scene: false,
      left_out: [],
      lengths: [],
      clothes: [],
    });
    expect(llm.requests).toHaveLength(1);

    // A cleared card is written again; the others and the scene card stay as they are.
    await patch(d.shots[1]!, { card: null });
    await patch(d.shots[2]!, { card: shotCard({ job: 'My own words' }) });
    expect((await draft()).json()).toMatchObject({ shots: ['S2-C1'], scene: false });
    expect(asked()).toContain('My own words');
    d = await film();
    expect(d.shots[2]!.card?.job).toBe('My own words');

    expect((await draft(true)).json()).toMatchObject({ shots: ['S2-C1', 'S2-C2'], scene: true });
    expect((await film()).shots[2]!.card?.job).toBe('She knows');
    expect((await draft(false, 'Nowhere')).statusCode).toBe(400);
  });

  it('keeps what was written while the model was writing', async () => {
    meanwhile = async () => {
      const d = await film();
      await patch(d.shots[1]!, { card: shotCard({ job: 'Typed meanwhile' }) });
      const card = sceneCard({ turn: 'Mine' });
      await inject('PUT', `/projects/${pid}/scene-card`, { part: 'Gran', card });
    };
    expect((await draft(true)).json()).toMatchObject({ shots: ['S2-C2'], scene: false });
    const d = await film();
    expect(d.shots[1]!.card?.job).toBe('Typed meanwhile');
    expect(d.parts[1]!.card?.turn).toBe('Mine');
  });

  it('clears empty cards, and a scene card follows its shots to a new part', async () => {
    const put = (part: string, card: unknown) =>
      inject('PUT', `/projects/${pid}/scene-card`, { part, card });
    expect((await put('Nowhere', sceneCard())).statusCode).toBe(404);
    await put('Sewer', sceneCard({ light: 'Green' }));
    let [first] = (await film()).shots;
    first = await patch(first!, { part: 'Below', card: shotCard({ job: '  ' }) });
    expect(first.card).toBeNull();
    let d = await film();
    expect(d.parts[0]).toMatchObject({ title: 'Below', card: { light: 'Green' } });
    await put('Below', sceneCard());
    d = await film();
    expect(d.parts[0]!.card).toBeNull();
  });

  it('gives the cards to the prompt writer, and says when they change after it', async () => {
    const words = 'The lamp lights the bench while rain runs down the glass. '.repeat(11);
    const written = {
      summary: '[reference generation] June lifts a bottle.',
      retention: 'None.',
      description: `A photoreal film at night. [Shot 1] ${words}The camera holds a static shot.`,
      soundscape: 'Rain on glass.',
      music: 'N/A',
    };
    answer = written;
    let s = (await film()).shots[2]!;
    const write = async () => (await inject('POST', `/shots/${s.id}/write-prompt`, {})).json();
    const codes = (w: { warnings: { code: string }[] }) => w.warnings.map((x) => x.code);
    const warned = async () => codes((await inject('GET', `/shots/${s.id}/preflight`)).json());

    // Without a card, about 130 words is too short, so it is written twice.
    expect(codes(await write())).toContain('DESCRIPTION_LENGTH');
    expect(asked()).not.toContain('The scene card');
    s = await patch(s, { prompt_sections: written });
    expect(await warned()).not.toContain('CARD_PROMPT');

    s = await patch(s, { card: shotCard({ framing: 'Medium close-up', slips: 'Her thumb' }) });
    const card = sceneCard({ people: 'June on the left' });
    await inject('PUT', `/projects/${pid}/scene-card`, { part: 'Gran', card });
    expect(await warned()).toContain('CARD_PROMPT');

    const n = llm.requests.length;
    expect(codes(await write())).not.toContain('DESCRIPTION_LENGTH');
    expect(llm.requests).toHaveLength(n + 1);
    for (const x of ['June on the left', 'Medium close-up', 'Her thumb', 'no voice file'])
      expect(asked()).toContain(x);
    s = await patch(s, { prompt_sections: written });
    expect(await warned()).not.toContain('CARD_PROMPT');
    // The scene card counts too.
    await inject('PUT', `/projects/${pid}/scene-card`, { part: 'Gran', card: null });
    expect(await warned()).toContain('CARD_PROMPT');
  });

  it('fits cards to one unbroken take, and leaves shots across a cut alone', async () => {
    const put = (s: Shot, body: object) => inject('PUT', `/shots/${s.id}/join`, body);
    await inject('POST', `/projects/${pid}/shots`, {
      request_id: 'r2',
      shots: [
        { part: 'Gran', title: 'The crack', description: 'The bottle cracks.' },
        { part: 'Gran', title: 'After', description: 'They wait.' },
      ],
    });
    const codes = ['S2-C1', 'S2-C2', 'S2-C3', 'S2-C4'];
    const reply = (n: string, some = codes) => ({
      scene: sceneCard({ turn: 'New' }),
      shots: some.map((shot) => ({
        shot,
        seconds: 5,
        ...shotCard({ job: n, framing: `${n} view`, starts: `${n} start`, ends: `${n} end` }),
      })),
      left_out: [],
      clothes: [],
    });
    const stale = async () => (await film()).shots.map((s) => s.card_stale);
    answer = reply('Cut');
    await draft();
    expect(asked()).not.toContain('unbroken camera take');
    expect(await stale()).toEqual([null, null, null, null, null]);

    // S2-C1, C2 and C3 become one take. Every card in it is behind; the one after the cut isn't.
    const [, , b, last] = (await film()).shots as [Shot, Shot, Shot, Shot];
    await put(b, { start: true });
    await put(last, { start: true });
    const [, sa, sb, sc, sd] = await stale();
    expect(sa).toContain('one take with S2-C2');
    expect(sb).toContain('one take with S2-C1 and S2-C3');
    expect(sc).toContain('one take with S2-C2');
    expect(sd).toBeNull();
    const checks = (await inject('GET', `/shots/${b.id}/preflight`)).json();
    expect(checks.warnings.map((w: { code: string }) => w.code)).toContain('CARD_JOIN');

    // Only the shot asked for changes, whatever the model sends, and it sees both sides.
    answer = reply('Fit');
    const one = await inject('POST', `/projects/${pid}/draft-cards`, { part: 'Gran', fit: [b.id] });
    expect(one.json()).toMatchObject({ shots: ['S2-C2'], scene: false });
    expect(asked()).toContain('S2-C1, S2-C2 and S2-C3 play as one unbroken camera take');
    expect(asked()).toContain('Write shot cards for: S2-C2.');
    const now = (await film()).shots;
    expect(now.map((s) => s.card?.job)).toEqual([undefined, 'Cut', 'Fit', 'Cut', 'Cut']);
    expect((await stale())[2]).toBeNull();

    // Drafting the scene again follows the joins too.
    answer = reply('Again');
    await draft(true);
    expect(asked()).toContain('S2-C1, S2-C2 and S2-C3 play as one unbroken camera take');
    expect(await stale()).toEqual([null, null, null, null, null]);

    // A new ending reaches the shot made from it; acting, and a start it isn't made from, don't.
    const [, a, , c] = (await film()).shots as [Shot, Shot, Shot, Shot];
    await patch(c, { card: { ...c.card!, starts: 'Elsewhere' } });
    const a2 = await patch(a, { card: { ...a.card!, hides: 'Fear' } });
    expect((await stale())[2]).toBeNull();
    await patch(a2, { card: { ...a2.card!, ends: 'Kai on his knees' } });
    expect((await stale())[2]).toContain('how S2-C1 ends');
    expect((await stale())[1]).toBeNull();

    // The prompt writer gets the plan on both sides.
    answer = { summary: 's', retention: 'r', description: 'd', soundscape: 's', music: 'N/A' };
    await inject('POST', `/shots/${b.id}/write-prompt`, {});
    for (const x of ['Kai on his knees', 'Elsewhere', 'those shots win'])
      expect(asked()).toContain(x);

    // Back to a cut: the card says so.
    await put(b, { start: false });
    expect((await stale())[2]).toContain('now starts on a cut');
  });
});
