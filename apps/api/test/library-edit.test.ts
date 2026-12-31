import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AssetBuild,
  AssetDetail,
  ProjectDetail,
  Shot,
  UploadedPicture,
  WordsCheck,
} from '@studio/shared';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { fakeLlm } from './fake-llm.js';
import { makeApp, multipart } from './helpers.js';

let app: FastifyInstance;
afterEach(() => app?.close());

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function importFile(kind: string, name: string, bytes: string | Buffer, project_id?: string) {
  const audio = kind === 'voice';
  const r = await app.inject({
    method: 'POST',
    url: '/api/library/import',
    ...multipart(
      { kind, name, ...(project_id && { project_id }) },
      {
        name: `${name}.${audio ? 'wav' : 'png'}`,
        type: audio ? 'audio/wav' : 'image/png',
        data: Buffer.from(bytes),
      },
    ),
  });
  return AssetDetail.parse(r.json().asset);
}
async function upload(bytes: string | Buffer) {
  const r = await app.inject({
    method: 'POST',
    url: '/api/library/pictures',
    ...multipart({}, { name: 'p.png', type: 'image/png', data: Buffer.from(bytes) }),
  });
  expect(r.statusCode).toBe(201);
  return UploadedPicture.parse(r.json());
}
const newProject = async (name: string, asset_ids: string[] = []) =>
  ProjectDetail.parse((await inject('POST', '/api/projects', { name, asset_ids })).json());
const project = async (id: string) =>
  ProjectDetail.parse((await inject('GET', `/api/projects/${id}`)).json());
const edit = (a: AssetDetail, body: object) =>
  inject('POST', `/api/library/${a.kind}/${a.id}/edit`, {
    base_version: a.current_version,
    exact_words: a.exact_words,
    ...body,
  });
async function shotWith(pid: string, description: string, refs: object[]) {
  const made = (
    await inject('POST', `/api/projects/${pid}/shots`, {
      request_id: description,
      shots: [{ title: 'One', description, duration_s: 5 }],
    })
  ).json() as { shots: Shot[] };
  const s = made.shots.at(-1)!;
  const r = await inject('PUT', `/api/shots/${s.id}/materials`, {
    expected_revision: s.revision,
    refs,
  });
  expect(r.statusCode).toBe(200);
  return Shot.parse(r.json());
}

describe('editing a library asset', () => {
  it('keeps only the full sheet, as a new version that projects move to when asked', async () => {
    app = await makeApp();
    let june = await importFile('character', 'June', 'bare legs');
    const [turn, sheet] = [await upload('turnaround'), await upload('sheet')];
    const look = { name: 'Look', sha256: june.latest.sha256 };
    const res = await edit(june, {
      exact_words: 'June, a red scarf',
      pictures: [
        look,
        { name: 'Turnaround', sha256: turn.sha256 },
        { name: 'full SHEET', sha256: sheet.sha256 },
      ],
    });
    june = AssetDetail.parse(res.json());
    expect(june).toMatchObject({ current_version: 2, exact_words: 'June, a red scarf' });
    expect(june.latest.views.map((v) => v.name)).toEqual(['Turnaround', 'Full sheet']);

    const one = await newProject('One', [june.id]);
    const two = await newProject('Two', [june.id]);
    const shot = await shotWith(one.project.id, 'She works.', [
      { asset_id: june.id, role: 'picture' },
    ]);
    expect(shot.refs[0]).toMatchObject({ url: sheet.url, sheet: true });

    june = AssetDetail.parse(
      (
        await edit(june, {
          exact_words: 'June, two red scarves',
          pictures: [{ name: 'Full sheet', sha256: sheet.sha256 }],
          project_ids: [one.project.id],
        })
      ).json(),
    );
    expect(june.current_version).toBe(3);
    expect(june.latest).toMatchObject({ cover: 'Full sheet', url: sheet.url, views: [] });
    // Older versions keep their pictures and words.
    expect(june.versions.map((v) => [v.version, v.exact_words, v.views.length])).toEqual([
      [3, 'June, two red scarves', 0],
      [2, 'June, a red scarf', 2],
      [1, '', 0],
    ]);
    const [a, b] = [await project(one.project.id), await project(two.project.id)];
    expect([a.assets[0]!.version, b.assets[0]!.version]).toEqual([3, 2]);
    expect(b.assets[0]!.url).toBe(`/api/files/${look.sha256}`);
    // The shot still sends the sheet, and H3 is still told it is one.
    expect(a.shots[0]!.refs[0]).toMatchObject({ version: 3, url: sheet.url, sheet: true });

    // Replacing the file keeps the rest.
    const again = await app.inject({
      method: 'POST',
      url: `/api/library/character/${june.id}/versions`,
      ...multipart({}, { name: 'n.png', type: 'image/png', data: Buffer.from('new') }),
    });
    expect(AssetDetail.parse(again.json().asset).latest).toMatchObject({
      version: 4,
      cover: 'Full sheet',
      exact_words: 'June, two red scarves',
    });

    // Back to an older one.
    const back = await inject('POST', `/api/library/character/${june.id}/current`, {
      version: 2,
      project_ids: [one.project.id],
    });
    expect(AssetDetail.parse(back.json())).toMatchObject({
      current_version: 2,
      exact_words: 'June, a red scarf',
    });
    expect((await project(one.project.id)).assets[0]!.version).toBe(2);
  });

  it('changes words in place, and refuses edits it can’t keep', async () => {
    app = await makeApp();
    const a = await importFile('prop', 'Trunk', 'trunk');
    const same = [{ name: 'Look', sha256: a.latest.sha256 }];
    const saved = AssetDetail.parse(
      (await edit(a, { pictures: same, exact_words: 'a steel trunk' })).json(),
    );
    expect(saved).toMatchObject({ current_version: 1, exact_words: 'a steel trunk' });

    const twice = [...same, { name: 'look', sha256: a.latest.sha256 }];
    expect((await edit(a, { pictures: twice })).json().detail.code).toBe('SAME_NAME');
    const gone = [{ name: 'Look', sha256: 'f'.repeat(64) }];
    expect((await edit(a, { pictures: gone })).json().detail.code).toBe('FILE_MISSING');
    expect((await edit(a, { pictures: same, base_version: 7 })).statusCode).toBe(409);
    expect((await edit(a, { pictures: [] })).statusCode).toBe(422);
  });

  it('starts a redo of a full sheet from its front figure', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sheet-'));
    const fake = fakeLlm((p) =>
      JSON.stringify(p.messages.at(-1)!.content).includes('tool_result')
        ? { content: [{ type: 'text', text: 'Pick one.' }] }
        : {
            content: [
              { type: 'tool_use', id: 'a', name: 'make_looks', input: { prompt: 'x', note: 'n' } },
            ],
          },
    );
    app = await makeApp(
      {
        DATA_DIR: dir,
        BUILTIN_WORKFLOWS_DIR: path.resolve(import.meta.dirname, '../../../workflows/builtin'),
      },
      { llm: () => fake.client },
    );
    const file = path.join(dir, 's.png');
    spawnSync(ffmpegPath(), ['-f', 'lavfi', '-i', 'color=red:s=400x100', '-frames:v', '1', file]);
    const a = await importFile('character', 'June', readFileSync(file));
    const pictures = [{ name: 'Full sheet', sha256: a.latest.sha256 }];
    expect((await edit(a, { pictures })).statusCode).toBe(200);
    const b = AssetBuild.parse(
      (
        await inject('POST', '/api/asset-builds', { kind: 'character', edit_asset_id: a.id })
      ).json(),
    );
    await inject('POST', `/api/asset-builds/${b.id}/messages`, { text: 'Add boots' });
    const db = new Database(path.join(dir, 'studio.db'), { readonly: true });
    const sha = db
      .prepare('SELECT front_sha256 FROM asset_versions WHERE version = 2')
      .pluck()
      .get();
    db.close();
    const png = (await inject('GET', `/api/files/${sha}`)).rawPayload;
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([92, 100]);
  });
});

describe('checking the words against the picture', () => {
  it('sends the picture and gives back what differs', async () => {
    const answer = {
      differences: [{ picture: 'a red scarf around her neck', words: 'not mentioned' }],
      suggestion: 'June, a red scarf in her hair and another at her neck',
    };
    const fake = fakeLlm(() => ({ content: [{ type: 'text', text: JSON.stringify(answer) }] }));
    app = await makeApp({}, { llm: () => fake.client });
    const a = await importFile('character', 'June', 'june');
    const body = { kind: 'character', name: 'June', words: 'June, a red scarf in her hair' };
    const r = await inject('POST', '/api/library/check-words', {
      ...body,
      sha256: a.latest.sha256,
    });
    expect(WordsCheck.parse(r.json())).toEqual(answer);
    const sent = JSON.stringify(fake.requests[0]!.messages);
    expect(sent).toContain('Words: June, a red scarf in her hair');
    expect(sent).toContain('"type":"image"');
    expect(sent).not.toContain('made from this request');
    // With no words yet, what the picture was made from helps to write them.
    await inject('POST', '/api/library/check-words', {
      ...body,
      words: '',
      about: 'A nurse at a workbench',
      sha256: a.latest.sha256,
    });
    expect(JSON.stringify(fake.requests[1]!.messages)).toContain(
      'made from this request: A nurse at a workbench',
    );
    // Nothing changes until someone saves it.
    expect((await inject('GET', `/api/library/character/${a.id}`)).json().exact_words).toBe('');
    const gone = await inject('POST', '/api/library/check-words', {
      ...body,
      sha256: 'f'.repeat(64),
    });
    expect(gone.statusCode).toBe(400);
  });

  it('says so when the model can’t look at pictures', async () => {
    const fake = fakeLlm(() => {
      throw Object.assign(new Error('no image input'), { status: 404 });
    });
    app = await makeApp({}, { llm: () => fake.client });
    const a = await importFile('character', 'June', 'june');
    const r = await inject('POST', '/api/library/check-words', {
      kind: 'character',
      words: 'June',
      sha256: a.latest.sha256,
    });
    expect(r.statusCode).toBe(502);
    expect(r.json().detail.message).toContain('takes pictures');
  });
});

describe('a character’s voice', () => {
  it('comes along into projects, and the prompt says whose it is', async () => {
    app = await makeApp();
    const june = await importFile('character', 'June Mercer', 'june');
    const voice = await importFile('voice', 'VOICE_june', 'june speaks');
    const p = await newProject('One', [june.id]);
    const link = (voice_id: string | null, id = june.id) =>
      inject('PATCH', `/api/library/character/${id}`, { voice_id });
    expect((await link(june.id)).statusCode).toBe(400);
    const linked = AssetDetail.parse((await link(voice.id)).json());
    expect(linked).toMatchObject({ current_version: 1, voice: { name: 'VOICE_june' } });
    // Into the project she is in already, and into the next one.
    const has = (d: ProjectDetail) => d.assets.map((a) => a.name).sort();
    expect(has(await project(p.project.id))).toEqual(['June Mercer', 'VOICE_june']);
    expect(has(await newProject('Two', [june.id]))).toEqual(['June Mercer', 'VOICE_june']);

    const shot = await shotWith(p.project.id, 'She says, "Not yet."', [
      { asset_id: june.id, role: 'picture' },
      { asset_id: voice.id, role: 'voice' },
    ]);
    expect(shot.refs[1]).toMatchObject({ name: 'VOICE_june', voice_of: 'June Mercer' });
    const seen = await inject('POST', '/api/prompts/shot_prompt/preview', {
      project_id: p.project.id,
      shot_id: shot.id,
    });
    expect(seen.body).toContain('the voice of June Mercer');

    expect(AssetDetail.parse((await link(null)).json()).voice).toBeNull();
    await link(voice.id);
    await inject('PUT', `/api/shots/${shot.id}/materials`, {
      expected_revision: shot.revision,
      refs: [],
    });
    // Removing the voice from the library leaves the character without one.
    expect((await inject('DELETE', `/api/library/voice/${voice.id}`)).statusCode).toBe(204);
    const after = await inject('GET', `/api/library/character/${june.id}`);
    expect(after.json().voice).toBeNull();
  });

  it('reminds the Director when a speaking shot leaves it out', async () => {
    const results: string[] = [];
    const calls = [
      { name: 'add_shots', input: { shots: [talk(['June Mercer'], [])] } },
      { name: 'add_shots', input: { shots: [talk(['June Mercer'], ['June Mercer'])] } },
    ];
    function talk(pictures: string[], voices: string[]) {
      return {
        title: 'Talk',
        description: 'She looks up and says, "Not yet."',
        duration_s: 5,
        pictures,
        voices,
      };
    }
    let n = 0;
    const fake = fakeLlm((p) => {
      const last = JSON.stringify(p.messages.at(-1)!.content);
      if (last.includes('tool_result')) results.push(last);
      const next = calls[n++];
      return next
        ? { content: [{ type: 'tool_use', id: `t${n}`, ...next }] }
        : { content: [{ type: 'text', text: 'Done.' }] };
    });
    app = await makeApp({}, { llm: () => fake.client });
    const june = await importFile('character', 'June Mercer', 'june');
    const voice = await importFile('voice', 'VOICE_june', 'june speaks');
    await inject('PATCH', `/api/library/character/${june.id}`, { voice_id: voice.id });
    const p = await newProject('One', [june.id]);
    await inject('POST', `/api/projects/${p.project.id}/chat/stream`, { text: 'Go' });
    expect(results[0]).toContain('needs the voice of June Mercer');
    expect(results[1]).not.toContain('needs the voice');
    const { shots } = await project(p.project.id);
    // Her own name picks her voice.
    expect(shots.map((s) => s.refs.length)).toEqual([1, 2]);
    expect(JSON.stringify(fake.requests[0]!.system)).toContain('whose voice is VOICE_june');
  });

  it('puts it on a shot where they only scream, before the prompt is written', async () => {
    const written = {
      summary: '[reference generation] <Subject 1> screams.',
      retention: '',
      description: 'Film look. [Shot 1] <Subject 1> throws her head back in a scream.',
      soundscape: 'A scream.',
      music: 'N/A',
    };
    const fake = fakeLlm(() => ({ content: [{ type: 'text', text: JSON.stringify(written) }] }));
    app = await makeApp({}, { llm: () => fake.client });
    const june = await importFile('character', 'June Mercer', 'june');
    const voice = await importFile('voice', 'VOICE_june', 'june speaks');
    await inject('PATCH', `/api/library/character/${june.id}`, { voice_id: voice.id });
    const p = await newProject('One', [june.id]);
    const add = async (description: string) => {
      const made = await inject('POST', `/api/projects/${p.project.id}/shots`, {
        request_id: description,
        shots: [{ title: 'Bite', description, duration_s: 6 }],
      });
      const s = Shot.parse(made.json().shots.at(-1));
      const refs = [{ asset_id: june.id, role: 'picture' }];
      const r = await inject('PUT', `/api/shots/${s.id}/materials`, {
        expected_revision: s.revision,
        refs,
      });
      return Shot.parse(r.json());
    };
    const codes = async (id: string) =>
      (await inject('GET', `/api/shots/${id}/preflight`))
        .json()
        .warnings.map((w: { code: string }) => w.code);

    const loud = await add('Close on June, screaming. No dialogue.');
    expect(await codes(loud.id)).toContain('SOUND_WITHOUT_VOICE');
    const r = (await inject('POST', `/api/shots/${loud.id}/write-prompt`, {})).json();
    const now = Shot.parse((await inject('GET', `/api/shots/${loud.id}`)).json());
    expect(now.refs.map((x) => x.name)).toEqual(['June Mercer', 'VOICE_june']);
    expect(r.revision).toBe(now.revision);
    // The writer hears of the voice, and is told when it leaves it out.
    expect(JSON.stringify(fake.requests[0]!.system)).toContain(
      '<Audio 1> the voice of June Mercer',
    );
    expect(JSON.stringify(fake.requests[1]!.messages)).toContain('in the voice referenced from');
    expect(r.warnings.map((w: { code: string }) => w.code)).toContain('VOICE_NOT_USED');

    const quiet = await add('June waits. A siren screams outside.');
    expect(await codes(quiet.id)).not.toContain('SOUND_WITHOUT_VOICE');
    await inject('POST', `/api/shots/${quiet.id}/write-prompt`, {});
    expect(Shot.parse((await inject('GET', `/api/shots/${quiet.id}`)).json()).refs).toHaveLength(1);
  });
});
