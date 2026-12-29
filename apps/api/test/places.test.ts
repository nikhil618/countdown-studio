import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ChatHistory, ProjectDetail, ShotCard, wrongPlaces } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { BlobStore } from '../src/lib/blobs.js';
import { ensureBlob, importAsset } from '../src/store/library.js';
import { checkShotPrompt } from '../src/store/promptguide.js';
import { getShot, patchShot } from '../src/store/shots.js';
import { setRetryWaits } from '../src/llm/places.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance | undefined;
beforeAll(() => setRetryWaits([1, 1]));
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const PLAN = {
  shot: 'S1-C1',
  action_in: 'on the street, above the grate',
  camera_in: 'in the sewer, looking up',
  camera_sees: 'the grate from below, with the night sky above',
  place_name: 'Street Grate From Below',
};
const VIEW = 'The grate from below, with the night sky and a street lamp above.';
const SHOWS = 'A brick sewer tunnel at eye level, looking along it.';
const PROMPT = { action: 'Kai walks.', camera: 'c', look: 'l', sound: 's', negative: 'n' };

/** A project with one shot and a Sewer Tunnel picture; the model calls `steps` in order. */
async function studio(steps: [string, unknown][], judge: () => string) {
  const data = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  const db = openDb(path.join(data, 'studio.db'));
  let n = 0;
  const fake = fakeLlm((p) => {
    if (String(p.system).startsWith('You check location pictures'))
      return { content: [{ type: 'text', text: judge() }] };
    if (p.output_config?.format)
      return { content: [{ type: 'text', text: JSON.stringify(PROMPT) }] };
    const s = steps[n++];
    return {
      content: [
        s
          ? { type: 'tool_use', id: `t${n}`, name: s[0], input: s[1] }
          : { type: 'text', text: 'Done.' },
      ],
    };
  });
  app = await makeApp({ DATA_DIR: data }, { db, llm: () => fake.client });
  const a = app;
  const post = (url: string, payload: object) => a.inject({ method: 'POST', url, payload });
  const id = ProjectDetail.parse((await post('/api/projects', { name: 'Countdown' })).json())
    .project.id;
  const file = { mime: 'image/png', filename: 'tunnel.png' };
  const put = await new BlobStore(path.join(data, 'blobs')).put(Readable.from([Buffer.from('x')]));
  const stored = { ...file, sha256: put.sha256, bytes: 1 };
  ensureBlob(db, stored);
  const place = { kind: 'scene' as const, name: 'Sewer Tunnel', notes: '', projectId: id };
  const { asset } = importAsset(db, { ...place, file: stored });
  await post(`/api/projects/${id}/shots`, {
    request_id: 'r1',
    shots: [{ title: 'Rain', description: 'Kai walks over the grate.', duration_s: 6 }],
  });
  const shot = () =>
    getShot(db, (db.$client.prepare('SELECT id FROM shots').get() as { id: string }).id);
  const chat = async () => {
    await post(`/api/projects/${id}/chat/stream`, { text: 'Pick the refs' });
    const all = fake.requests.map((r) => JSON.stringify(r.messages.at(-1)!.content));
    return { all, last: all.at(-1)! };
  };
  return { db, fake, shot, chat, assetId: asset.id };
}
const verdict = (fits: boolean) => () =>
  JSON.stringify({
    view: VIEW,
    places: [{ number: 1, shows: SHOWS, fits, why: 'It looks along the tunnel.' }],
  });
const refs = { shot: 'S1-C1', pictures: ['Sewer Tunnel'], reason: 'The place' };

describe('places', () => {
  it('refuses a place that is where the camera stands, not what it sees', async () => {
    const s = await studio(
      [
        ['set_refs', refs],
        ['plan_shot', PLAN],
        ['set_refs', refs],
      ],
      verdict(false),
    );
    const { all } = await s.chat();
    expect(all[1]).toContain('Call plan_shot for S1-C1 first');
    // The model is shown the picture itself.
    expect(all[2]).toContain('"type":"image"');
    expect(all[3]).toContain('button to build Street Grate From Below');
    expect(all[4]).toContain('Sewer Tunnel does not fit. It looks along the tunnel.');
    expect(s.db.$client.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 });
    // The Director now knows what the picture shows.
    expect(JSON.stringify(s.fake.requests.at(-1)!.messages)).toContain(
      `[the picture shows: ${SHOWS}]`,
    );
  });

  it('allows a place that fits, and looks at each picture once', async () => {
    const s = await studio(
      [
        ['plan_shot', PLAN],
        ['plan_shot', PLAN],
        ['set_refs', refs],
      ],
      verdict(true),
    );
    const { all, last } = await s.chat();
    expect(last).toContain('Proposed ');
    expect(all.filter((m) => m.includes('"type":"image"'))).toHaveLength(1);
  });

  it('warns about a wrong place already on a shot until the description changes', async () => {
    const s = await studio([['plan_shot', PLAN]], verdict(false));
    s.db.$client
      .prepare(
        "INSERT INTO shot_refs (shot_id, position, asset_id, role) VALUES (?, 0, ?, 'picture')",
      )
      .run(s.shot().id, s.assetId);
    const { last } = await s.chat();
    expect(last).toContain('suggest refs without it');
    expect(wrongPlaces(s.shot()).map((p) => p.name)).toEqual(['Sewer Tunnel']);
    expect(checkShotPrompt(s.db, s.shot()).warnings.map((w) => w.code)).toContain('PLACE_MISMATCH');

    const { id, revision } = s.shot();
    patchShot(s.db, id, { expected_revision: revision, description: 'Kai stands in the tunnel.' });
    expect(s.shot().staging).toBeNull();
  });

  it('still saves the plan when the model cannot compare the pictures', async () => {
    const s = await studio(
      [
        ['plan_shot', PLAN],
        ['set_refs', refs],
      ],
      () => 'not json',
    );
    const { all, last } = await s.chat();
    expect(all[2]).toContain('could not be compared');
    expect(last).toContain('Proposed ');
    expect(s.shot().staging).toMatchObject({ action_in: PLAN.action_in, places: null });
  });

  /** The chat that went wrong: Sewer Tunnel already on the shot, then plan and write. */
  const replay = async (judge: () => string) => {
    const s = await studio(
      [
        ['get_shot', { shot: 'S1-C1' }],
        ['plan_shot', PLAN],
        ['write_prompt', { shot: 'S1-C1' }],
      ],
      judge,
    );
    s.db.$client
      .prepare(
        "INSERT INTO shot_refs (shot_id, position, asset_id, role) VALUES (?, 0, ?, 'picture')",
      )
      .run(s.shot().id, s.assetId);
    const { last } = await s.chat();
    const h = ChatHistory.parse(
      (
        await app!.inject({
          method: 'GET',
          url: `/api/projects/${s.shot().project_id}/chat/history`,
        })
      ).json(),
    );
    return { ...s, last, steps: h.turns[0]!.steps };
  };
  const busy = () => {
    throw Object.assign(new Error('Overloaded'), { status: 529 });
  };

  it('tries again when the model is busy, offers the build and holds the prompt', async () => {
    let n = 0;
    const s = await replay(() => (n++ ? verdict(false)() : busy()));
    expect(s.steps.map((x) => x.ok)).toEqual([true, true, false]);
    expect(s.steps[1]!.needs).toEqual([
      {
        name: 'Street Grate From Below',
        kind: 'scene',
        description: `${VIEW} Seen from this camera: in the sewer, looking up. The place is empty: no people, no parts of people.`,
        shots: ['S1-C1'],
      },
    ]);
    expect(s.last).toContain('S1-C1 still has Sewer Tunnel');
    expect(s.shot().prompt_sections).toBeNull();
    expect(s.shot().staging?.camera_sees).toBe(VIEW);
  });

  it('asks once for a place, even when the model asks for it again', async () => {
    const need = (name: string) => ({ name, kind: 'scene', description: 'A wet grate' });
    const s = await studio(
      [
        ['plan_shot', PLAN],
        ['request_assets', { needs: [need('street grate from below ')] }],
        ['request_assets', { needs: [need('Street Grate From Below'), need('Alley')] }],
      ],
      verdict(false),
    );
    const { all, last } = await s.chat();
    expect(all.join()).toContain('already has a button to build street grate from below');
    expect(last).toContain('Asked the filmmaker to build Alley.');
    const url = `/api/projects/${s.shot().project_id}/chat/history`;
    const h = ChatHistory.parse((await app!.inject({ method: 'GET', url })).json());
    expect(h.turns[0]!.steps.map((x) => x.needs?.map((n) => n.name))).toEqual([
      ['Street Grate From Below'],
      undefined,
      ['Alley'],
    ]);
  });

  it('stops when the model stays busy', async () => {
    const s = await replay(busy);
    expect(s.steps.map((x) => x.ok)).toEqual([true, false, false]);
    expect(s.shot().staging).toBeNull();
    expect(s.shot().prompt_sections).toBeNull();
  });

  it('asks for the picture of someone the shot card puts in the frame', async () => {
    const s = await studio(
      [
        ['plan_shot', PLAN],
        ['set_refs', refs],
        ['write_prompt', { shot: 'S1-C1' }],
        ['write_prompt', { shot: 'S1-C1', leave_out: true }],
      ],
      verdict(true),
    );
    const { id, revision, project_id: projectId } = s.shot();
    const file = { ...{ mime: 'image/png', filename: 'j.png' }, sha256: 'a'.repeat(64), bytes: 1 };
    ensureBlob(s.db, file);
    const june = { kind: 'character' as const, name: 'June Mercer', notes: '', projectId, file };
    importAsset(s.db, june);
    const card = ShotCard.parse({ framing: 'June at the bench on the right.' });
    patchShot(s.db, id, { expected_revision: revision, card });
    const codes = async () => {
      const r = await app!.inject({ method: 'GET', url: `/api/shots/${id}/preflight` });
      return (r.json() as { warnings: { code: string }[] }).warnings.map((w) => w.code);
    };
    expect(await codes()).toContain('CAST_MISSING');

    const { all } = await s.chat();
    expect(all.some((m) => m.includes('these refs leave June Mercer out'))).toBe(true);
    expect(all.some((m) => m.includes('Suggest refs that include June Mercer'))).toBe(true);
    // Kept out on purpose: the writer is told not to swap in a stranger.
    const writer = all.filter((m) => m.includes('keep June Mercer out of the frame'));
    expect(writer.length).toBeGreaterThan(0);
  });
});
