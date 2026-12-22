import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProjectDetail, wrongPlaces } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { BlobStore } from '../src/lib/blobs.js';
import { ensureBlob, importAsset } from '../src/store/library.js';
import { checkShotPrompt } from '../src/store/promptguide.js';
import { getShot, patchShot } from '../src/store/shots.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp } from './helpers.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const PLAN = {
  shot: 'S1-C1',
  action_in: 'on the street, above the grate',
  camera_in: 'in the sewer, looking up',
  camera_sees: 'the grate from below, with the night sky above',
};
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
    expect(all[3]).toContain('call request_assets for a new one');
    expect(all[4]).toContain('Sewer Tunnel does not fit. It looks along the tunnel.');
    expect(s.db.$client.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 });
    // The Director now knows what the picture shows.
    expect(String(s.fake.requests.at(-1)!.system)).toContain(`[the picture shows: ${SHOWS}]`);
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
});
