import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetDetail, ImportResult, ProjectDetail, Shot } from '@studio/shared';
import { makeApp, multipart, png } from './helpers.js';

let app: FastifyInstance;
beforeEach(async () => {
  app = await makeApp();
});
afterEach(async () => app.close());

async function importImage(fields: Record<string, string>, seed = 0) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/library/import',
    ...multipart(fields, { name: 'kai.png', type: 'image/png', data: png(seed) }),
  });
  return { res, body: res.statusCode < 300 ? ImportResult.parse(res.json()) : undefined };
}

async function newProject(body: Record<string, unknown> = { name: 'The Countdown' }) {
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: body });
  expect(res.statusCode).toBe(201);
  return ProjectDetail.parse(res.json());
}

describe('projects', () => {
  it('creates, lists, patches with a revision guard, and deletes with confirmation', async () => {
    const d = await newProject({
      name: 'The Countdown',
      story: 'Kai runs.',
      direction: 'Rain, neon',
    });
    expect(d.project.revision).toBe(1);

    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json();
    expect(list).toHaveLength(1);

    const ok = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${d.project.id}`,
      payload: { expected_revision: 1, name: 'Countdown' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().project.revision).toBe(2);

    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${d.project.id}`,
      payload: { expected_revision: 1, name: 'Again' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().detail.code).toBe('STALE_REVISION');

    const wrong = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${d.project.id}`,
      payload: { confirmation: 'nope' },
    });
    expect(wrong.statusCode).toBe(400);
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${d.project.id}`,
      payload: { confirmation: 'Countdown' },
    });
    expect(del.statusCode).toBe(204);
    expect(
      (await app.inject({ method: 'GET', url: `/api/projects/${d.project.id}` })).statusCode,
    ).toBe(404);
  });

  it('rejects invalid input with 422', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '' } });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0].loc).toEqual(['name']);
  });
});

describe('shots', () => {
  it('saves where the action and the camera are, and clears it with a new description', async () => {
    const d = await newProject();
    const made = await app.inject({
      method: 'POST',
      url: `/api/projects/${d.project.id}/shots`,
      payload: { request_id: 'r1', shots: [{ part: 'The grab', title: 'The stalk' }] },
    });
    const { id } = made.json().shots[0];
    let revision = 1;
    const patch = async (body: object) => {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/shots/${id}`,
        payload: { expected_revision: revision, ...body },
      });
      if (res.statusCode === 200) revision = Shot.parse(res.json()).revision;
      return res;
    };
    const staging = {
      action_in: 'on the street',
      camera_in: 'in the sewer, looking up',
      camera_sees: 'the grate from below',
      places: null,
    };
    expect((await patch({ staging })).json().staging).toEqual(staging);
    expect((await patch({ title: 'The wait' })).json().staging).toEqual(staging);
    expect((await patch({ description: 'Kai waits.' })).json().staging).toBeNull();
    // Both at once: the new plan belongs to the new description.
    expect((await patch({ description: 'Kai runs.', staging })).json().staging).toEqual(staging);
    expect((await patch({ staging: null })).json().staging).toBeNull();
    expect((await patch({ staging: { action_in: 'x' } })).statusCode).toBe(422);
  });

  it('creates shots idempotently, codes them by part, reorders and deletes', async () => {
    const d = await newProject();
    const body = {
      request_id: 'r1',
      shots: [
        { part: 'The grab', title: 'The stalk', duration_s: 10 },
        { part: 'The grab', title: 'The grab' },
        { part: 'Sewer', title: 'Into the sewer' },
      ],
    };
    const first = await app.inject({
      method: 'POST',
      url: `/api/projects/${d.project.id}/shots`,
      payload: body,
    });
    expect(first.statusCode).toBe(201);
    const shots = first.json().shots.map((s: unknown) => Shot.parse(s));
    expect(shots.map((s: Shot) => s.code)).toEqual(['S1-C1', 'S1-C2', 'S2-C1']);

    const again = await app.inject({
      method: 'POST',
      url: `/api/projects/${d.project.id}/shots`,
      payload: body,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().deduplicated).toBe(true);
    expect(again.json().shots.map((s: Shot) => s.id)).toEqual(shots.map((s: Shot) => s.id));

    const reused = await app.inject({
      method: 'POST',
      url: `/api/projects/${d.project.id}/shots`,
      payload: { ...body, shots: [{ title: 'Other' }] },
    });
    expect(reused.statusCode).toBe(409);

    // Move the sewer shot to the front.
    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/shots/${shots[2].id}`,
      payload: { expected_revision: 1, position: 0 },
    });
    expect(moved.statusCode).toBe(200);
    const detail = ProjectDetail.parse(
      (await app.inject({ method: 'GET', url: `/api/projects/${d.project.id}` })).json(),
    );
    expect(detail.shots.map((s) => s.title)).toEqual(['Into the sewer', 'The stalk', 'The grab']);
    expect(detail.parts.map((p) => p.title)).toEqual(['Sewer', 'The grab']);
    expect(detail.project.counts.shots).toBe(3);

    const stale = await app.inject({
      method: 'DELETE',
      url: `/api/shots/${shots[0].id}`,
      payload: { expected_revision: 9 },
    });
    expect(stale.statusCode).toBe(409);
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/shots/${shots[0].id}`,
      payload: { expected_revision: 1 },
    });
    expect(del.statusCode).toBe(204);
  });
});

describe('library', () => {
  it('imports, deduplicates identical files, and serves the bytes', async () => {
    const a = await importImage({ kind: 'character', name: 'Kai' });
    expect(a.res.statusCode).toBe(201);
    expect(a.body!.asset.current_version).toBe(1);

    const b = await importImage({ kind: 'character', name: 'Kai again' });
    expect(b.res.statusCode).toBe(200);
    expect(b.body!.deduplicated).toBe(true);
    expect(b.body!.asset.id).toBe(a.body!.asset.id);

    const file = await app.inject({ method: 'GET', url: a.body!.asset.latest.url });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('image/png');
    expect(file.rawPayload.equals(png(0))).toBe(true);
  });

  it('refuses the wrong file type for the kind', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/library/import',
      ...multipart({ kind: 'voice' }, { name: 'x.png', type: 'image/png', data: png() }),
    });
    expect(res.statusCode).toBe(415);
  });

  it('replaces a file as a new version while projects keep their pin', async () => {
    const d = await newProject();
    const a = (await importImage({ kind: 'character', name: 'Kai', project_id: d.project.id }))
      .body!.asset;
    expect(a.projects).toEqual([{ project_id: d.project.id, version: 1 }]);

    const v2 = await app.inject({
      method: 'POST',
      url: `/api/library/character/${a.id}/versions`,
      ...multipart({}, { name: 'kai2.png', type: 'image/png', data: png(1) }),
    });
    expect(v2.statusCode).toBe(201);
    const after = AssetDetail.parse(v2.json().asset);
    expect(after.current_version).toBe(2);
    expect(after.versions.map((v) => v.version)).toEqual([2, 1]);

    let assets = (
      await app.inject({ method: 'GET', url: `/api/projects/${d.project.id}/assets` })
    ).json();
    expect(assets[0]).toMatchObject({ version: 1, latest_version: 2 });

    assets = (
      await app.inject({
        method: 'PUT',
        url: `/api/projects/${d.project.id}/assets/${a.id}`,
        payload: {},
      })
    ).json();
    expect(assets[0]).toMatchObject({ version: 2, latest_version: 2 });
  });

  it('edits exact prompt words and filters by project', async () => {
    const d = await newProject();
    const a = (await importImage({ kind: 'prop', name: 'Steel trunk' })).body!.asset;
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/library/prop/${a.id}`,
      payload: { exact_words: 'a heavy steel trunk with dented corners' },
    });
    expect(patched.json().exact_words).toBe('a heavy steel trunk with dented corners');
    expect(
      (await app.inject({ method: 'GET', url: `/api/library?project_id=${d.project.id}` })).json(),
    ).toEqual([]);
    await app.inject({
      method: 'PUT',
      url: `/api/projects/${d.project.id}/assets/${a.id}`,
      payload: {},
    });
    expect(
      (await app.inject({ method: 'GET', url: `/api/library?project_id=${d.project.id}` })).json(),
    ).toHaveLength(1);
    expect(
      (await app.inject({ method: 'GET', url: '/api/library?kind=character' })).json(),
    ).toEqual([]);
  });

  it('links refs to shots and refuses removal while used', async () => {
    const d = await newProject();
    const kai = (await importImage({ kind: 'character', name: 'Kai', project_id: d.project.id }))
      .body!.asset;
    const loose = (await importImage({ kind: 'scene', name: 'Tunnel' }, 5)).body!.asset;
    const shot = Shot.parse(
      (
        await app.inject({
          method: 'POST',
          url: `/api/projects/${d.project.id}/shots`,
          payload: { request_id: 'a', shots: [{ part: 'Sewer', title: 'In' }] },
        })
      ).json().shots[0],
    );

    const notIn = await app.inject({
      method: 'PUT',
      url: `/api/shots/${shot.id}/materials`,
      payload: { expected_revision: 1, refs: [{ asset_id: loose.id, role: 'picture' }] },
    });
    expect(notIn.statusCode).toBe(400);
    expect(notIn.json().detail.code).toBe('ASSET_NOT_IN_PROJECT');

    const ok = await app.inject({
      method: 'PUT',
      url: `/api/shots/${shot.id}/materials`,
      payload: { expected_revision: 1, refs: [{ asset_id: kai.id, role: 'picture' }] },
    });
    expect(ok.statusCode).toBe(200);
    expect(Shot.parse(ok.json()).refs[0]).toMatchObject({ name: 'Kai', version: 1 });

    const asset = AssetDetail.parse(
      (await app.inject({ method: 'GET', url: `/api/library/character/${kai.id}` })).json(),
    );
    expect(asset.used_by).toEqual([
      {
        project_id: d.project.id,
        project_name: 'The Countdown',
        shot_id: shot.id,
        shot_code: 'S1-C1',
        archived: false,
      },
    ]);

    const del = await app.inject({ method: 'DELETE', url: `/api/library/character/${kai.id}` });
    expect(del.statusCode).toBe(409);
    expect(del.json().detail.code).toBe('ASSET_IN_USE');
    const unpin = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${d.project.id}/assets/${kai.id}`,
    });
    expect(unpin.statusCode).toBe(409);

    await app.inject({
      method: 'PUT',
      url: `/api/shots/${shot.id}/materials`,
      payload: { expected_revision: 2, refs: [] },
    });
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/library/character/${kai.id}` })).statusCode,
    ).toBe(204);
  });

  it('lets an asset go once only archived projects use it', async () => {
    const kai = (await importImage({ kind: 'character', name: 'Kai' })).body!.asset;
    const put = (url: string, payload: object) =>
      app.inject({ method: 'PUT', url: `/api${url}`, payload });
    const use = async (name: string) => {
      const d = await newProject({ name, asset_ids: [kai.id] });
      const made = await app.inject({
        method: 'POST',
        url: `/api/projects/${d.project.id}/shots`,
        payload: { request_id: name, shots: [{ part: 'Sewer', title: 'In' }] },
      });
      const shot = Shot.parse(made.json().shots[0]);
      const refs = [{ asset_id: kai.id, role: 'picture' }];
      const r = await put(`/shots/${shot.id}/materials`, { expected_revision: 1, refs });
      expect(r.statusCode).toBe(200);
      return { project: d.project.id, shot: shot.id };
    };
    const remove = () => app.inject({ method: 'DELETE', url: `/api/library/character/${kai.id}` });
    const old = await use('Old one');
    const current = await use('New one');

    const away = await put(`/projects/${old.project}/archived`, { archived: true });
    expect(ProjectDetail.parse(away.json()).project.archived_at).toBeTruthy();

    // The project in use still holds it, and is the only one named.
    const refused = await remove();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().detail.message).toContain('New one');
    expect(refused.json().detail.message).not.toContain('Old one');

    await put(`/projects/${current.project}/archived`, { archived: true });
    // One brought back holds it again.
    await put(`/projects/${old.project}/archived`, { archived: false });
    expect((await remove()).statusCode).toBe(409);
    await put(`/projects/${old.project}/archived`, { archived: true });
    expect((await remove()).statusCode).toBe(204);

    const back = ProjectDetail.parse(
      (await put(`/projects/${old.project}/archived`, { archived: false })).json(),
    );
    expect(back.project.archived_at).toBeNull();
    expect(back.assets).toEqual([]);
    expect(back.shots).toHaveLength(1);
    expect(back.shots[0]).toMatchObject({ id: old.shot, refs: [] });
  });
});
