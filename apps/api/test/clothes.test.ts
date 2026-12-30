import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { and, eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DraftCardsResult, Preflight, ProjectDetail, type Shot } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { assetVersions } from '../src/db/schema.js';
import { BlobStore } from '../src/lib/blobs.js';
import { ensureBlob, importAsset } from '../src/store/library.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const WET =
  'KAI, a lean young man, slate-blue zip hoodie soaked with rain, gray T-shirt, indigo jeans';
const DRY = 'KAI, a lean young man, slate-blue zip hoodie, gray T-shirt, indigo jeans';
const HANDS = 'two slender scarred hands, faded slate-blue denim jacket cuffs at the wrists';
const NOTHING = {
  scene: { turn: '', people: '', camera: '', light: '', sound: '', starts: '', ends: '' },
  shots: [] as unknown[],
  left_out: [],
  clothes: [] as { character: string; story_says: string }[],
};
const written = (description: string) => ({
  summary: '[reference generation] <Subject 1> waits in line.',
  retention: '<Subject 1> (appears in [Shot 1]): fully_preserved - the face and clothes are kept.',
  description: `A photoreal film. [Shot 1] ${description}`,
  soundscape: 'A crowd roars.',
  music: 'N/A',
});

/** The arena scene: Kai's sheet shows a wet hoodie, the story a thrift-store jacket. */
async function arena(descriptions: string[]) {
  const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  const db = openDb(path.join(data, 'studio.db'));
  const answers: unknown[] = [];
  const llm = fakeLlm(() => ({
    content: [{ type: 'text', text: JSON.stringify(answers.shift()) }],
  }));
  app = await makeApp({ DATA_DIR: data }, { db, llm: () => llm.client });
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app!.inject({
      method: method as 'GET',
      url: `/api${url}`,
      payload: payload as object,
    });
    return { status: r.statusCode, body: r.json() };
  };
  const pid = ProjectDetail.parse((await call('POST', '/projects', { name: 'S1' })).body).project
    .id;
  const blobs = new BlobStore(path.join(data, 'blobs'));
  const add = async (kind: 'character' | 'prop', name: string, words: string, dry = false) => {
    const put = await blobs.put(Readable.from([Buffer.from(name)]));
    const file = { mime: 'image/png', filename: `${name}.png`, sha256: put.sha256, bytes: 1 };
    ensureBlob(db, file);
    const a = importAsset(db, { kind, name, notes: '', projectId: pid, file });
    db.update(assetVersions)
      .set({
        exactWords: words,
        ...(dry && {
          views: [
            { name: 'Dry clothes', sha256: put.sha256, sheet: true, words: DRY, added: true },
          ],
        }),
      })
      .where(and(eq(assetVersions.assetId, a.asset.id), eq(assetVersions.version, 1)))
      .run();
    return a.asset.id;
  };
  const kai = await add('character', 'Kai Mercer', WET, true);
  const hands = await add('prop', "Kai's Scarred Hands", HANDS);
  await call('POST', `/projects/${pid}/shots`, {
    request_id: 'r1',
    shots: descriptions.map((description, i) => ({
      part: 'Arena',
      title: `Shot ${i}`,
      description,
    })),
  });
  const film = async () => ProjectDetail.parse((await call('GET', `/projects/${pid}`)).body);
  const refs = async (s: Shot, list: { asset_id: string; picture?: string }[]) => {
    const now = (await film()).shots.find((x) => x.id === s.id)!;
    const r = await call('PUT', `/shots/${s.id}/materials`, {
      expected_revision: now.revision,
      refs: list.map((x) => ({ role: 'picture', ...x })),
    });
    expect(r.status).toBe(200);
    return r.body as Shot;
  };
  const problems = async (s: Shot) =>
    Preflight.parse((await call('GET', `/shots/${s.id}/preflight`)).body)
      .problems.map((p) => p.code)
      .filter((c) => /LOOK|CLOTHES/.test(c));
  const look = (picture: string | null, asset_id = kai) =>
    call('PUT', `/projects/${pid}/scene-look`, { part: 'Arena', asset_id, picture });
  return { call, answers, llm, pid, kai, hands, film, refs, problems, look };
}

it('asks about clothes the picture does not show before any card is written', async () => {
  const a = await arena(['Kai, in a thrift-store jacket, moves up with the line.']);
  const [s] = (await a.film()).shots;
  await a.refs(s!, [{ asset_id: a.kai }]);
  const draft = async () =>
    DraftCardsResult.parse(
      (await a.call('POST', `/projects/${a.pid}/draft-cards`, { part: 'Arena' })).body,
    );
  // The shot's own words say it, so no model is asked.
  expect((await draft()).clothes).toEqual([
    { asset_id: a.kai, name: 'Kai Mercer', story: 'thrift-store jacket' },
  ]);
  expect(a.llm.requests).toHaveLength(0);
  expect(await a.problems(s!)).toEqual(['LOOK_NEEDED']);
  const refused = await a.call('POST', `/shots/${s!.id}/write-prompt`, {});
  expect(refused.status).toBe(502);
  expect(JSON.stringify(refused.body)).toContain('thrift-store jacket');

  // Once chosen, the cards are written with the choice, and nothing asks again.
  expect((await a.look('Dry clothes')).status).toBe(200);
  expect((await a.film()).shots[0]!.refs[0]!.picture).toBe('Dry clothes');
  a.answers.push({ ...NOTHING, clothes: [{ character: 'Kai Mercer', story_says: 'a jacket' }] });
  expect((await draft()).clothes).toEqual([]);
  expect(JSON.stringify(a.llm.requests[0]!.messages)).toContain(`Kai Mercer: ${DRY}`);
  expect(await a.problems(s!)).toEqual([]);
});

it('stops for clothes that only the story mentions, and keeps the question', async () => {
  const a = await arena(['Kai waits in the line.']);
  const [s] = (await a.film()).shots;
  await a.refs(s!, [{ asset_id: a.kai }]);
  a.answers.push({ ...NOTHING, clothes: [{ character: 'kai mercer', story_says: 'a jacket' }] });
  const r = await a.call('POST', `/projects/${a.pid}/draft-cards`, { part: 'Arena' });
  expect(r.body).toMatchObject({ scene: false, shots: [], clothes: [{ story: 'a jacket' }] });
  expect((await a.film()).parts[0]!.looks).toEqual([
    { asset_id: a.kai, picture: null, story: 'a jacket' },
  ]);
});

it('keeps one look in every shot of a scene', async () => {
  const a = await arena(['He waits.', 'He steps up.', 'He stares.']);
  const [one, two, three] = (await a.film()).shots;
  await a.refs(one!, [{ asset_id: a.kai, picture: 'Dry clothes' }]);
  await a.refs(two!, [{ asset_id: a.kai }]);
  expect(await a.problems(one!)).toEqual(['LOOK_MIXED']);
  await a.look('Dry clothes');
  expect(await a.problems(one!)).toEqual([]);
  expect(await a.problems(two!)).toEqual([]);
  // One added later starts with the scene's look; another picture on one shot is caught.
  expect((await a.refs(three!, [{ asset_id: a.kai }])).refs[0]!.picture).toBe('Dry clothes');
  await a.refs(three!, [{ asset_id: a.kai, picture: '' }]);
  expect(await a.problems(three!)).toEqual(['LOOK_MISMATCH']);
  expect((await a.look('Raincoat')).status).toBe(400);
});

it('checks a close-up of someone against what they wear', async () => {
  const a = await arena(['The hands rise.']);
  const [s] = (await a.film()).shots;
  await a.refs(s!, [{ asset_id: a.hands }]);
  expect(await a.problems(s!)).toEqual(['CLOSEUP_CLOTHES']);
});

it('blocks a prompt that dresses someone, and has the writer fix its own', async () => {
  const a = await arena(['Kai waits in the line.']);
  const [s] = (await a.film()).shots;
  const now = await a.refs(s!, [{ asset_id: a.kai, picture: 'Dry clothes' }]);
  const bad = written('<Subject 1> stands on the left in a worn denim jacket.');
  const good = written('<Subject 1> stands on the left. Teenagers in formal jackets wait behind.');
  a.answers.push(bad, good);
  const r = await a.call('POST', `/shots/${s!.id}/write-prompt`, {});
  expect(r.status).toBe(200);
  expect(r.body.prompt_sections.description).toContain('formal jackets');
  expect(JSON.stringify(a.llm.requests[0]!.messages)).toContain('Clothes come only from');
  const subjects = r.body.prompt_sections.subjects as string;
  await a.call('PATCH', `/shots/${s!.id}`, {
    expected_revision: now.revision,
    prompt_sections: { ...bad, subjects },
  });
  expect(await a.problems(s!)).toEqual(['CLOTHES_MISMATCH']);
});
