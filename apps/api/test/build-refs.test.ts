import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetBuild, AssetDetail } from '@studio/shared';
import { ffmpegPath } from '../src/render/clipcheck.js';
import { fakeLlm } from './fake-llm.js';
import { SAMPLE_GRAPH } from './fake-comfy.js';
import { makeApp, multipart } from './helpers.js';

const BUILTINS = path.resolve(import.meta.dirname, '../../../workflows/builtin');
let app: FastifyInstance;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'refs-'));
});
afterEach(() => app?.close());

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

function picture(color: string, size = '40x60') {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'ref-')), 'p.png');
  spawnSync(ffmpegPath(), [
    ...['-f', 'lavfi', '-i', `color=${color}:s=${size}`],
    ...['-frames:v', '1', file],
  ]);
  return readFileSync(file);
}
async function importKai(data = picture('red')) {
  const r = await app.inject({
    method: 'POST',
    url: '/api/library/import',
    ...multipart({ kind: 'character', name: 'Kai' }, { name: 'k.png', type: 'image/png', data }),
  });
  return AssetDetail.parse(r.json().asset);
}
const newBuild = async (body: object = {}) =>
  AssetBuild.parse(
    (
      await inject('POST', '/api/asset-builds', { kind: 'character', name: 'Young Kai', ...body })
    ).json(),
  );
const say = async (id: string, text: string, attachments: object[] = []) =>
  AssetBuild.parse(
    (await inject('POST', `/api/asset-builds/${id}/messages`, { text, attachments })).json(),
  );
type Job = { prompt: string; inputs: { pictures: { sha256: string }[] } };
const jobOf = (b: AssetBuild, round = 0): Job => {
  const db = new Database(path.join(dir, 'studio.db'), { readonly: true });
  const j = db
    .prepare('SELECT prompt, inputs FROM jobs WHERE id = ?')
    .get(b.rounds[round]!.options[0]!.job_id) as { prompt: string; inputs: string };
  db.close();
  return { prompt: j.prompt, inputs: JSON.parse(j.inputs) };
};

const looks = (input: object) => ({
  type: 'tool_use' as const,
  id: 'a',
  name: 'make_looks',
  input: { prompt: 'A boy of eight in a red jumper', note: 'n', ...input },
});
/** A chat model that calls these tools in turn, then says it is done. */
const script = (...calls: object[]) =>
  fakeLlm(() => {
    const next = calls.shift();
    return { content: [next ?? { type: 'text', text: 'Done.' }] } as never;
  });

describe('reference pictures of a build', () => {
  it('go to the chat model and the picture model with every option', async () => {
    const how = '<Picture 1> is partially preserved: the eyes and hair remain, now aged eight.';
    const fake = script(looks({ references: how }), { type: 'text', text: 'Ok' }, looks({}));
    app = await makeApp(
      { DATA_DIR: dir, BUILTIN_WORKFLOWS_DIR: BUILTINS },
      { llm: () => fake.client },
    );
    const kai = await importKai();
    let b = await newBuild();
    expect(b.ref_room).toBe(3);
    const ref = { sha256: kai.latest.sha256, name: 'Kai', asset_id: kai.id };
    b = AssetBuild.parse(
      (
        await inject('PATCH', `/api/asset-builds/${b.id}`, {
          refs: [{ ...ref, keep: 'the same person, aged 8' }],
        })
      ).json(),
    );
    expect(b.refs[0]!.url).toBe(kai.latest.url);

    b = await say(b.id, 'Kai as a child');
    const sent = JSON.stringify(fake.requests[0]!.messages);
    expect(sent).toContain('"type":"image"');
    expect(sent).toContain('<Picture 1> is Kai, from the library');
    expect(sent).toContain('the same person, aged 8');
    let job = jobOf(b);
    expect(job.inputs.pictures.map((p) => p.sha256)).toEqual([kai.latest.sha256]);
    expect(job.prompt).toContain(how);
    expect(job.prompt).toMatch(/A boy of eight in a red jumper$/);
    // The views are made from the look, so its own prompt has no tags.
    expect(b.rounds[0]!.prompt).toBe('A boy of eight in a red jumper');

    // Shown once; without the model's own words, the filmmaker's go to the picture model.
    b = await say(b.id, 'Again');
    expect(JSON.stringify(fake.requests.at(-1)!.messages).split('"type":"image"')).toHaveLength(2);
    job = jobOf(b, 1);
    expect(job.prompt).toContain('takes this from <Picture 1>: the same person, aged 8.');
  });

  it('can be added from the chat, by library name or from an attached picture', async () => {
    const use = (id: string, name: string) => ({
      type: 'tool_use',
      id,
      name: 'use_reference',
      input: { name },
    });
    const fake = script(use('a', 'Kay'), use('b', 'kai'), use('c', 'jumper.png'), looks({}));
    app = await makeApp(
      { DATA_DIR: dir, BUILTIN_WORKFLOWS_DIR: BUILTINS },
      { llm: () => fake.client },
    );
    const kai = await importKai();
    const up = (
      await app.inject({
        method: 'POST',
        url: '/api/attachments',
        ...multipart({}, { name: 'jumper.png', type: 'image/png', data: picture('blue') }),
      })
    ).json() as { sha256: string };
    let b = await newBuild();
    b = await say(b.id, 'Use Kai, in this jumper', [
      { sha256: up.sha256, name: 'jumper.png', mime: 'image/png' },
    ]);
    expect(b.refs.map((r) => r.name)).toEqual(['Kai', 'jumper.png']);
    expect(JSON.stringify(fake.requests[1]!.messages.at(-1))).toContain('The library has: Kai.');
    const shown = JSON.stringify(fake.requests[2]!.messages.at(-1));
    expect(shown).toContain('Kai is <Picture 1>');
    expect(shown).toContain('"type":"image"');
    const job = jobOf(b);
    expect(job.inputs.pictures.map((p) => p.sha256)).toEqual([kai.latest.sha256, up.sha256]);
    expect(job.prompt).toContain('the eye colour, the skin tone');
  });

  it('come after the current picture of a redo, and a sheet sends its front figure', async () => {
    const fake = script(looks({}));
    app = await makeApp(
      { DATA_DIR: dir, BUILTIN_WORKFLOWS_DIR: BUILTINS },
      { llm: () => fake.client },
    );
    const kai = await importKai();
    const sheet = await app.inject({
      method: 'POST',
      url: '/api/library/pictures',
      ...multipart({}, { name: 's.png', type: 'image/png', data: picture('green', '400x100') }),
    });
    let b = await newBuild({ edit_asset_id: kai.id });
    await inject('PATCH', `/api/asset-builds/${b.id}`, {
      refs: [{ sha256: sheet.json().sha256, name: 'June', picture: 'Full sheet' }],
    });
    b = await say(b.id, 'Match June');
    const job = jobOf(b);
    expect(job.inputs.pictures[0]!.sha256).toBe(kai.latest.sha256);
    const front = (await inject('GET', `/api/files/${job.inputs.pictures[1]!.sha256}`)).rawPayload;
    expect([front.readUInt32BE(16), front.readUInt32BE(20)]).toEqual([92, 100]);
    expect(job.prompt).toContain(
      '<Picture 1> shows the character of the target image as it is now',
    );
    expect(job.prompt).toContain('<Picture 2> is a reference picture');
  });

  it('are refused, not dropped, by a workflow that takes no pictures', async () => {
    const fake = script(looks({}));
    app = await makeApp({ DATA_DIR: dir }, { llm: () => fake.client });
    const kai = await importKai();
    const graph = structuredClone(SAMPLE_GRAPH) as Record<string, { class_type: string }>;
    for (const [k, n] of Object.entries(graph)) if (n.class_type === 'LoadImage') delete graph[k];
    const wf = (
      await inject('POST', '/api/workflows', { name: 'Words only', purpose: 'character', graph })
    ).json();
    await inject('PUT', '/api/workflow-defaults', { purpose: 'character', workflow_id: wf.id });
    let b = await newBuild();
    expect(b.ref_room).toBe(0);
    const ref = { sha256: kai.latest.sha256, name: 'Kai', asset_id: kai.id };
    const twice = await inject('PATCH', `/api/asset-builds/${b.id}`, { refs: [ref, ref] });
    expect(twice.json().detail.code).toBe('SAME_PICTURE');
    await inject('PATCH', `/api/asset-builds/${b.id}`, { refs: [ref] });
    b = await say(b.id, 'Kai as a child');
    expect(b.rounds).toHaveLength(0);
    expect(JSON.stringify(fake.requests.at(-1)!.messages)).toContain(
      'Words only takes no reference pictures',
    );
  });
});

describe('the trigger word of a LoRA', () => {
  it('is shown on the build and told to the chat model, only when the workflow adds one', async () => {
    const fake = script(looks({}));
    app = await makeApp(
      { DATA_DIR: dir, BUILTIN_WORKFLOWS_DIR: BUILTINS },
      { llm: () => fake.client },
    );
    let b = await newBuild();
    expect(b.trigger_word).toBeNull();
    const fams = (await inject('GET', '/api/workflows')).json() as {
      name: string;
      purpose: string;
      live: { id: string };
    }[];
    const sciFi = fams.find((f) => f.purpose === 'character' && f.name.includes('DC Sci-Fi'))!;
    await inject('PUT', '/api/workflow-defaults', {
      purpose: 'character',
      workflow_id: sciFi.live.id,
    });
    b = await say(b.id, 'A boy of the future');
    expect(b.trigger_word).toBe('DCSC1F1');
    expect(JSON.stringify(fake.requests[0]!.messages.at(-1))).toContain(
      'puts its trigger word, DCSC1F1, before every prompt by itself',
    );
    // The word stays out of the prompt the studio keeps: the workflow adds it.
    expect(jobOf(b).prompt).not.toContain('DCSC1F1');
  });
});
