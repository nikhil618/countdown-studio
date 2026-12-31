import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetBuild, AssetDetail, Preflight, ProjectDetail, Shot } from '@studio/shared';
import { fakeLlm } from './fake-llm.js';
import { startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp, multipart, png, writePrompt } from './helpers.js';

const BUILTINS = path.resolve(import.meta.dirname, '../../../workflows/builtin');
let app: FastifyInstance;
let pod: FakeComfy | undefined;
afterEach(async () => {
  await app?.close();
  await pod?.close();
  pod = undefined;
  delete process.env.TEST_POD_PASSWORD;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function addPod() {
  process.env.TEST_POD_PASSWORD = 'sesame';
  pod = await startFakeComfy({ password: 'sesame' });
  pod.ext = 'png';
  pod.pollsToFinish = 0;
  pod.classes = readdirSync(BUILTINS)
    .filter((x) => x.endsWith('.json'))
    .flatMap((f) => {
      const { graph } = JSON.parse(readFileSync(path.join(BUILTINS, f), 'utf8'));
      return Object.values(graph as Record<string, { class_type: string }>);
    })
    .map((n) => n.class_type);
  pod.pngFor = (f) => Buffer.from(`png ${f}`);
  await inject('POST', '/api/pods', {
    name: 'Pod 5090',
    url: pod.url,
    username: 'studio',
    password_env: 'TEST_POD_PASSWORD',
    max_concurrent: 4,
  });
}
async function settle(done: () => Promise<boolean>) {
  for (let i = 0; i < 60 && !(await done()); i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  }
}

/** A chat model that gives the picture its own words, then makes the options. */
const model = (words: string) =>
  fakeLlm((p) => {
    if (JSON.stringify(p.messages.at(-1)!.content).includes('tool_result'))
      return { content: [{ type: 'text', text: 'Pick one.' }] };
    return {
      content: [
        { type: 'tool_use', id: 'w', name: 'set_words', input: { words } },
        {
          type: 'tool_use',
          id: 'l',
          name: 'make_looks',
          input: { prompt: 'The same picture, but dry', note: 'Dry' },
        },
      ],
    };
  });

/** An imported asset, on version 1 in a project, on one shot. */
async function setUp(kind: 'character' | 'scene', name: string) {
  const { project } = ProjectDetail.parse(
    (await inject('POST', '/api/projects', { name: 'Countdown' })).json(),
  );
  const { asset } = (
    await app.inject({
      method: 'POST',
      url: '/api/library/import',
      ...multipart(
        { kind, name, project_id: project.id },
        { name: 'a.png', type: 'image/png', data: png(1) },
      ),
    })
  ).json();
  await inject('PATCH', `/api/library/${kind}/${asset.id}`, { exact_words: `${name}, soaked` });
  const made = (
    await inject('POST', `/api/projects/${project.id}/shots`, {
      request_id: 'r',
      shots: [{ title: 'One', duration_s: 5 }],
    })
  ).json();
  const id = made.shots[0].id as string;
  await setRefs(id, [{ asset_id: asset.id, role: 'picture' }]);
  return { pid: project.id, asset: AssetDetail.parse(asset), shotId: id };
}
const getShot = async (id: string) => Shot.parse((await inject('GET', `/api/shots/${id}`)).json());
const setRefs = async (id: string, refs: object[]) =>
  inject('PUT', `/api/shots/${id}/materials`, {
    expected_revision: (await getShot(id)).revision,
    refs,
  });
const getAsset = async (a: { kind: string; id: string }) =>
  AssetDetail.parse((await inject('GET', `/api/library/${a.kind}/${a.id}`)).json());

/** Goes from Add a view to a build whose pictures are all accepted. */
async function build(a: AssetDetail, pid: string, view_name: string) {
  const body = { kind: a.kind, project_id: pid, edit_asset_id: a.id, view_name };
  const { id } = AssetBuild.parse(
    (await inject('POST', '/api/asset-builds', { hold_views: true, ...body })).json(),
  );
  const get = async () => AssetBuild.parse((await inject('GET', `/api/asset-builds/${id}`)).json());
  await inject('POST', `/api/asset-builds/${id}/messages`, { text: 'Now dry' });
  await settle(async () => (await get()).rounds[0]!.options.every((o) => o.status === 'ready'));
  const job_id = (await get()).rounds[0]!.options[1]!.job_id;
  await inject('POST', `/api/asset-builds/${id}/look`, { job_id });
  await settle(async () => (await get()).views.every((v) => v.status === 'ready'));
  await inject('POST', `/api/asset-builds/${id}/views/all/accept`, {});
  return { id, b: await get() };
}

describe('adding a view to a finished asset', () => {
  it('makes a full sheet beside the pictures it has, for shots that pick it', async () => {
    const fake = model('Kai, in a dry hoodie');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { pid, asset, shotId } = await setUp('character', 'Kai');
    const { id, b } = await build(asset, pid, 'Dry clothes');

    // The chat model sees Kai as he is, and is told what stays.
    const sent = JSON.stringify(fake.requests[0]!.messages);
    expect(sent).toContain('"type":"image"');
    expect(sent).toContain('Its exact words are: Kai, soaked.');
    expect(b.views.map((v) => v.name)).toEqual(['Full sheet']);
    expect(b.more_views).toEqual([]);
    const label = (await inject('GET', '/api/jobs')).json()[0].label;
    expect(label).toContain('Kai, Dry clothes');

    const saved = await inject('POST', `/api/asset-builds/${id}/save`, {});
    expect(saved.statusCode).toBe(200);
    const kai = await getAsset(asset);
    expect(kai).toMatchObject({ name: 'Kai', current_version: 1, exact_words: 'Kai, soaked' });
    expect(kai.latest.sha256).toBe(asset.latest.sha256);
    expect(kai.latest.views).toMatchObject([
      { name: 'Dry clothes', words: 'Kai, in a dry hoodie' },
    ]);
    expect(b.views[0]!.url).toBe(kai.latest.views[0]!.url);

    // The shot is as it was until the view is picked.
    expect((await getShot(shotId)).refs[0]!.url).toBe(asset.latest.url);
    const picked = await setRefs(shotId, [
      { asset_id: asset.id, role: 'picture', picture: 'Dry clothes' },
    ]);
    expect(picked.statusCode).toBe(200);
    await writePrompt(app, shotId, '<Subject 1> walks in.');
    let s = await getShot(shotId);
    expect(s.refs[0]).toMatchObject({
      name: 'Kai',
      picture: 'Dry clothes',
      sheet: true,
      url: kai.latest.views[0]!.url,
    });
    const words = JSON.stringify(s.prompt_sections);
    expect(words).toContain('Kai, in a dry hoodie');
    expect(words).not.toContain('soaked');

    // Changing something else on the shot keeps it, and so does giving the view another name.
    await setRefs(shotId, [{ asset_id: asset.id, role: 'picture' }]);
    expect((await getShot(shotId)).refs[0]!.picture).toBe('Dry clothes');
    const edit = async (pictures: object[]) =>
      inject('POST', `/api/library/character/${asset.id}/edit`, {
        base_version: (await getAsset(asset)).current_version,
        pictures,
        exact_words: 'Kai, soaked',
        project_ids: [pid],
      });
    const look = { name: 'Look', sha256: kai.latest.sha256 };
    await edit([look, { name: 'Dry', sha256: kai.latest.views[0]!.sha256 }]);
    s = await getShot(shotId);
    expect(s.refs[0]).toMatchObject({ picture: 'Dry', sheet: true, version: 2 });
    expect((await getAsset(asset)).latest.views[0]!.words).toBe('Kai, in a dry hoodie');

    // Taken away, the shot sends the usual picture and says so before it renders.
    await edit([look]);
    s = await getShot(shotId);
    expect(s.refs[0]).toMatchObject({ url: asset.latest.url });
    const check = Preflight.parse((await inject('GET', `/api/shots/${shotId}/preflight`)).json());
    expect(check.warnings.map((w) => w.code)).toContain('PICTURE_GONE');
  });

  it('adds a place’s look as it is, and a redo keeps it', async () => {
    const fake = model('The street, soaked');
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    await addPod();
    const { pid, asset } = await setUp('scene', 'The street');
    const { id, b } = await build(asset, pid, 'At night');
    expect(b.views).toEqual([]);
    await inject('POST', `/api/asset-builds/${id}/save`, {});
    let street = await getAsset(asset);
    // The same words as before are not its own.
    expect(street.latest.views).toEqual([
      expect.objectContaining({ name: 'At night', url: b.look!.url }),
    ]);
    expect(street.latest.views[0]!.words).toBeUndefined();

    const redo = AssetBuild.parse(
      (
        await inject('POST', '/api/asset-builds', {
          hold_views: true,
          kind: 'scene',
          edit_asset_id: asset.id,
        })
      ).json(),
    ).id;
    const get = async () =>
      AssetBuild.parse((await inject('GET', `/api/asset-builds/${redo}`)).json());
    await inject('POST', `/api/asset-builds/${redo}/messages`, { text: 'Wider' });
    await settle(async () => (await get()).rounds[0]!.options.every((o) => o.status === 'ready'));
    const job_id = (await get()).rounds[0]!.options[0]!.job_id;
    await inject('POST', `/api/asset-builds/${redo}/look`, { job_id });
    for (const v of (await get()).views)
      await inject('DELETE', `/api/asset-builds/${redo}/views/${encodeURIComponent(v.name)}`);
    await inject('POST', `/api/asset-builds/${redo}/save`, {});
    street = await getAsset(asset);
    expect(street.current_version).toBe(2);
    expect(street.latest.views.map((v) => v.name)).toEqual(['At night']);
  });

  it('needs a finished asset, a name of its own and a picture that is there', async () => {
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS });
    const { asset, shotId } = await setUp('character', 'Kai');
    const start = (body: object) =>
      inject('POST', '/api/asset-builds', { hold_views: true, kind: 'character', ...body });
    expect((await start({ view_name: 'Dry' })).statusCode).toBe(400);
    const same = await start({ edit_asset_id: asset.id, view_name: 'full sheet' });
    expect(same.json().detail.code).toBe('VIEW_EXISTS');
    const none = await setRefs(shotId, [
      { asset_id: asset.id, role: 'picture', picture: 'Dry clothes' },
    ]);
    expect(none.json().detail.code).toBe('NO_PICTURE');
  });
});
