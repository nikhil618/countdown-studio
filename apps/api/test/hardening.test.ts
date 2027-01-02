import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import {
  Backups,
  IssueList,
  Job,
  Pod,
  ProblemList,
  ProjectDetail,
  Shot,
  SystemSettings,
} from '@studio/shared';
import { makeApp, writePrompt } from './helpers.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { openDb } from '../src/db/index.js';
import { backupName, listBackups, parseBackupName, pruneBackups } from '../src/lib/backups.js';
import { listIssues, recordIssue } from '../src/store/issues.js';
import { LogStream, pruneLogs } from '../src/lib/logs.js';

let app: FastifyInstance;
let fake: FakeComfy | undefined;

afterEach(async () => {
  await app?.close();
  await fake?.close();
  fake = undefined;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function setup(dispatcher: Record<string, unknown> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'builtin-'));
  await writeFile(
    path.join(dir, 'text-to-video.json'),
    JSON.stringify({ name: 'Text to video', purpose: 'shot_video', graph: SAMPLE_GRAPH }),
  );
  app = await makeApp(
    { BUILTIN_WORKFLOWS_DIR: dir },
    { dispatcher: { autostart: false, lostAfterMs: 0, downPingMs: 0, ...dispatcher } },
  );
  fake = await startFakeComfy();
  const pod = Pod.parse(
    (
      await inject('POST', '/api/pods', {
        name: 'Pod 1',
        url: fake.url,
        auth: 'none',
        max_concurrent: 1,
        hourly_rate: 2,
      })
    ).json(),
  );
  const d = ProjectDetail.parse(
    (await inject('POST', '/api/projects', { name: 'Countdown', frame_shape: '16:9' })).json(),
  );
  const made = Shot.parse(
    (
      await inject('POST', `/api/projects/${d.project.id}/shots`, {
        request_id: 'r1',
        shots: [{ part: 'Sewer', title: 'Run', description: 'Kai runs.', duration_s: 5 }],
      })
    ).json().shots[0],
  );
  const shot = Shot.parse(await writePrompt(app, made.id, 'A boy runs.'));
  return { pod, project: d.project, shot };
}

async function round() {
  await app.dispatcher.tick();
  await app.dispatcher.idle();
}

const problems = async (q = '') =>
  ProblemList.parse((await inject('GET', `/api/problems${q}`)).json());

describe('render time limit', () => {
  it('stops a render that runs too long, and reports it', async () => {
    const { shot, project } = await setup({ renderTimeoutMs: 0 });
    fake!.pollsToFinish = 1000;
    const job = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    for (let i = 0; i < 5; i++) await round();

    const j = Job.parse((await inject('GET', `/api/jobs/${job.id}`)).json());
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/Rendered for more than 0 seconds on Pod 1, so it was stopped/);
    expect(fake!.interrupted).toBe(1);

    const list = await problems();
    expect(list.unseen).toBe(1);
    expect(list.items[0]).toMatchObject({
      kind: 'job_timeout',
      job_id: job.id,
      project_id: project.id,
      shot_code: 'S1-C1',
      seen: false,
    });
  });

  it('reads the limit from Settings', async () => {
    await setup();
    const s = SystemSettings.parse((await inject('GET', '/api/settings/system')).json());
    expect(s).toEqual({
      ...{ render_timeout_min: 60, backup_every_hours: 6, backups_kept: 10 },
      fast_shots: true,
      draft_shots: false,
    });
    const r = await inject('PUT', '/api/settings/system', { render_timeout_min: 90 });
    expect(SystemSettings.parse(r.json()).render_timeout_min).toBe(90);
    expect(
      (await inject('PUT', '/api/settings/system', { render_timeout_min: 1 })).statusCode,
    ).toBe(422);
  });
});

describe('problems', () => {
  it('records failed renders and pods going down once each, and marks them seen', async () => {
    const { shot } = await setup();
    fake!.failNext = true;
    await inject('POST', `/api/shots/${shot.id}/submit`, {});
    for (let i = 0; i < 5; i++) await round();
    fake!.down = true;
    await app.dispatcher.pingAll();
    await app.dispatcher.pingAll();

    let list = await problems();
    expect(list.items.map((p) => p.kind).sort()).toEqual(['job_failed', 'pod_down']);
    expect(list.items.find((p) => p.kind === 'pod_down')!.message).toMatch(/^Pod 1: /);

    // Live events carry new problems.
    const seen: unknown[] = [];
    const stop = app.events.subscribe((e) => seen.push(e));
    fake!.down = false;
    await app.dispatcher.pingAll();
    fake!.down = true;
    await app.dispatcher.pingAll();
    app.events.poll();
    stop();
    expect(seen).toContainEqual(expect.objectContaining({ type: 'problem', kind: 'pod_down' }));

    const first = list.items[0]!.id;
    expect((await inject('POST', '/api/problems/seen', { ids: [first] })).json()).toEqual({
      marked: 1,
    });
    list = await problems('?unseen=true');
    expect(list.items.map((p) => p.id)).not.toContain(first);
    await inject('POST', '/api/problems/seen', {});
    expect((await problems()).unseen).toBe(0);
  });

  it('deletes one problem, or clears them all', async () => {
    const { shot } = await setup();
    fake!.failNext = true;
    await inject('POST', `/api/shots/${shot.id}/submit`, {});
    for (let i = 0; i < 5; i++) await round();
    fake!.down = true;
    await app.dispatcher.pingAll();
    let list = await problems();
    expect(list.items).toHaveLength(2);

    const one = list.items[0]!.id;
    expect((await inject('DELETE', `/api/problems/${one}`)).statusCode).toBe(204);
    expect((await inject('DELETE', `/api/problems/${one}`)).statusCode).toBe(404);
    list = await problems();
    expect(list.items.map((p) => p.id)).not.toContain(one);
    expect(list.unseen).toBe(1);

    expect((await inject('POST', '/api/problems/delete', {})).json()).toEqual({ deleted: 1 });
    expect(await problems()).toEqual({ items: [], unseen: 0 });
  });

  it('refuses to delete a project while a render is on a pod, then clears its problems', async () => {
    const { shot, project } = await setup();
    fake!.failNext = true;
    await inject('POST', `/api/shots/${shot.id}/submit`, {});
    for (let i = 0; i < 5; i++) await round();
    expect((await problems()).items).toHaveLength(1);

    fake!.pollsToFinish = 1000;
    const job = Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    for (let i = 0; i < 3; i++) await round();
    const busy = await inject('DELETE', `/api/projects/${project.id}`, {
      confirmation: 'Countdown',
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().detail.code).toBe('PROJECT_RENDERING');
    const archive = () => inject('PUT', `/api/projects/${project.id}/archived`, { archived: true });
    expect((await archive()).json().detail.code).toBe('PROJECT_RENDERING');

    // Once the render is off the pod, the project and its problems go.
    await inject('POST', `/api/jobs/${job.id}/cancel`, {});
    for (let i = 0; i < 3; i++) await round();
    expect((await archive()).statusCode).toBe(200);
    const del = await inject('DELETE', `/api/projects/${project.id}`, {
      confirmation: 'Countdown',
    });
    expect(del.statusCode).toBe(204);
    expect((await problems()).items).toHaveLength(0);
  });

  it('deletes takes and keeps the shot, but not a render under way', async () => {
    const { shot, project } = await setup();
    const render = async () =>
      Job.parse((await inject('POST', `/api/shots/${shot.id}/submit`, {})).json());
    const remove = (...job_ids: string[]) =>
      inject('DELETE', `/api/shots/${shot.id}/takes`, { job_ids });
    const takes = async () =>
      (await inject('GET', `/api/shots/${shot.id}/takes`)).json().map((j: Job) => j.id);
    const one = await render();
    for (let i = 0; i < 5; i++) await round();
    const two = await render();
    for (let i = 0; i < 5; i++) await round();
    await inject('PUT', `/api/shots/${shot.id}/cut`, { job_id: one.id });

    const kept = Shot.parse((await remove(one.id)).json());
    expect(kept).toMatchObject({ status: 'succeeded', cut_job_id: null, revision: shot.revision });
    expect(await takes()).toEqual([two.id]);

    fake!.pollsToFinish = 1000;
    const busy = await render();
    for (let i = 0; i < 3; i++) await round();
    // All or nothing: a render under way is not a take.
    expect((await remove(two.id, busy.id)).statusCode).toBe(404);
    expect(await takes()).toEqual([two.id]);
    await inject('POST', `/api/jobs/${busy.id}/cancel`, {});

    expect(Shot.parse((await remove(two.id)).json()).status).toBe('approved');
    const left = ProjectDetail.parse((await inject('GET', `/api/projects/${project.id}`)).json());
    expect(left.shots.map((s) => [s.id, s.title])).toEqual([[shot.id, 'Run']]);
  });

  it('deletes a shot with its takes, waiting renders and problems, but not off a pod', async () => {
    const { shot, project } = await setup();
    const other = Shot.parse(
      (
        await inject('POST', `/api/projects/${project.id}/shots`, {
          request_id: 'r2',
          shots: [{ part: 'Sewer', title: 'Hide', description: 'Kai hides.', duration_s: 5 }],
        })
      ).json().shots[0],
    );
    await writePrompt(app, other.id, 'A boy hides.');
    const render = async (id: string) =>
      Job.parse((await inject('POST', `/api/shots/${id}/submit`, {})).json());
    const remove = () =>
      inject('DELETE', `/api/shots/${shot.id}`, { expected_revision: shot.revision });

    fake!.failNext = true;
    const failed = await render(shot.id);
    for (let i = 0; i < 5; i++) await round();
    const take = await render(shot.id);
    const kept = await render(other.id);
    for (let i = 0; i < 8; i++) await round();
    const status = async (id: string) => (await inject('GET', `/api/jobs/${id}`)).json().status;
    expect([await status(take.id), await status(kept.id)]).toEqual(['succeeded', 'succeeded']);
    expect((await problems()).items).toHaveLength(1);

    fake!.pollsToFinish = 1000;
    const onPod = await render(shot.id);
    for (let i = 0; i < 3; i++) await round();
    const busy = await remove();
    expect(busy.statusCode).toBe(409);
    expect(busy.json().detail).toMatchObject({ code: 'SHOT_RENDERING', job_ids: [onPod.id] });
    await inject('POST', `/api/jobs/${onPod.id}/cancel`, {});

    // With its pod away, the next render waits.
    fake!.down = true;
    await app.dispatcher.pingAll();
    const waiting = await render(shot.id);
    await round();
    expect(await status(waiting.id)).toBe('queued');
    expect((await remove()).statusCode).toBe(204);
    for (const j of [failed, take, onPod, waiting])
      expect((await inject('GET', `/api/jobs/${j.id}`)).statusCode).toBe(404);
    expect((await problems()).items.map((p) => p.kind)).toEqual(['pod_down']);
    expect(await status(kept.id)).toBe('succeeded');
    const left = ProjectDetail.parse((await inject('GET', `/api/projects/${project.id}`)).json());
    expect(left.shots.map((s) => [s.id, s.code])).toEqual([[other.id, 'S1-C1']]);
    // Nothing is left for a pod to pick up.
    await round();
  });

  it('answers an unexpected error with a reference to the log', async () => {
    app = await makeApp();
    app.get('/api/boom', async () => {
      throw new Error('kaboom');
    });
    const r = await inject('GET', '/api/boom');
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({
      detail: 'Something went wrong in the studio.',
      ref: expect.any(String),
    });
  });
});

describe('backups', () => {
  it('takes a backup on request and lists it', async () => {
    await setup();
    const r = await inject('POST', '/api/backups');
    expect(r.statusCode).toBe(201);
    const b = Backups.parse((await inject('GET', '/api/backups')).json());
    expect(b.items).toHaveLength(1);
    expect(b.items[0]).toMatchObject({ reason: 'manual', name: r.json().name });
    expect(b.last_at).toBe(b.items[0]!.created_at);
    expect(Date.parse(b.next_at!)).toBeGreaterThan(Date.now() + 5 * 3_600_000);
    // The copy is a working database with the project in it.
    const copy = new Database(path.join(b.dir, b.items[0]!.name), { readonly: true });
    expect(copy.prepare('SELECT count(*) AS n FROM projects').get()).toEqual({ n: 1 });
    copy.close();
  });

  it('keeps the newest few, and upgrade backups apart', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'backups-'));
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    for (let i = 0; i < 6; i++) {
      writeFileSync(path.join(dir, backupName('auto', new Date(t0 + i * 3_600_000))), 'x');
      writeFileSync(path.join(dir, backupName('upgrade', new Date(t0 + i * 3_600_000))), 'x');
    }
    writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    pruneBackups(dir, 2);
    const left = listBackups(dir);
    expect(left.filter((b) => b.reason === 'auto').map((b) => b.created_at)).toEqual([
      '2026-12-01T05:00:00.000Z',
      '2026-12-01T04:00:00.000Z',
    ]);
    expect(left.filter((b) => b.reason === 'upgrade')).toHaveLength(3);
    expect(existsSync(path.join(dir, 'notes.txt'))).toBe(true);
    expect(parseBackupName('studio-2026-12-18T19-05-41-123Z-manual.db')).toEqual({
      at: '2026-12-18T19:05:41.123Z',
      reason: 'manual',
    });
  });

  it('copies the database before an upgrade changes it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'upgrade-'));
    const file = path.join(dir, 'studio.db');
    const db = openDb(file);
    // Undo the newest migrations, as if the database came from an earlier release.
    db.$client.exec(`
      INSERT INTO blobs VALUES ('${'a'.repeat(64)}', 'image/png', 1, 'then');
      INSERT INTO assets (id, kind, name, created_at, updated_at)
        VALUES ('ast_1', 'character', 'Kai', 'then', 'then');
      INSERT INTO asset_versions (asset_id, version, sha256, filename, created_at)
        VALUES ('ast_1', 1, '${'a'.repeat(64)}', 'kai.png', 'then');
      INSERT INTO workflows (id, family, version, name, purpose, source, filename, graph, mapping, live, created_at)
        VALUES ('wf_1', 'custom_1', 1, 'Fight', 'shot_video', 'custom', 'f.json',
          '{"1":{"inputs":{"lora_name":"H3_Combat_V2.safetensors"}}}', '{}', 1, 'then');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('prj_1', 'Ep', 'then', 'then');
      INSERT INTO shots (id, project_id, position, title, prompt_sections, created_at, updated_at)
        VALUES ('s_1', 'prj_1', 0, 'Fight', '{"description":"prfight2. They clash."}', 'then', 'then'),
               ('s_2', 'prj_1', 1, 'Calm', '{"description":"She waits."}', 'then', 'then');
      DROP TABLE scene_looks;
      DROP INDEX jobs_upscale_of;
      ALTER TABLE jobs DROP COLUMN upscale_of;
      ALTER TABLE exports DROP COLUMN size;
      ALTER TABLE shot_refs DROP COLUMN picture;
      ALTER TABLE asset_builds DROP COLUMN view_name;
      ALTER TABLE asset_builds DROP COLUMN refs;
      ALTER TABLE projects DROP COLUMN pattern;
      ALTER TABLE shots DROP COLUMN style;
      ALTER TABLE projects DROP COLUMN archived_at;
      ALTER TABLE shots DROP COLUMN card_fit;
      ALTER TABLE assets DROP COLUMN voice_id;
      ALTER TABLE assets ADD COLUMN exact_words TEXT NOT NULL DEFAULT '';
      UPDATE assets SET exact_words = 'Kai, a grey hoodie';
      ALTER TABLE asset_versions DROP COLUMN cover;
      ALTER TABLE asset_versions DROP COLUMN exact_words;
      ALTER TABLE asset_versions DROP COLUMN front_sha256;
    `);
    db.$client.pragma('user_version = 32');
    db.$client.close();

    const upgraded = openDb(file);
    // Each version gets the words its asset had.
    expect(upgraded.$client.prepare('SELECT exact_words FROM asset_versions').all()).toEqual([
      { exact_words: 'Kai, a grey hoodie' },
    ]);
    // The fight that is there already becomes an action shot, with the workflow it was made with.
    expect(upgraded.$client.prepare('SELECT style FROM shots ORDER BY position').all()).toEqual([
      { style: 'action' },
      { style: 'take' },
    ]);
    expect(
      upgraded.$client
        .prepare("SELECT workflow_id FROM workflow_defaults WHERE purpose = 'shot_action'")
        .all(),
    ).toEqual([{ workflow_id: 'wf_1' }]);
    expect(upgraded.$client.prepare('SELECT pattern FROM projects').all()).toEqual([
      { pattern: 'takes' },
    ]);
    upgraded.$client.close();
    const kept = listBackups(path.join(dir, 'backups'));
    expect(kept.map((b) => b.reason)).toEqual(['upgrade']);
    const old = new Database(path.join(dir, 'backups', kept[0]!.name), { readonly: true });
    expect(old.pragma('user_version', { simple: true })).toBe(32);
    old.close();

    // Opening an up-to-date database makes no copy.
    openDb(file).$client.close();
    expect(listBackups(path.join(dir, 'backups'))).toHaveLength(1);
  });
});

describe('issue log', () => {
  const issues = async (q = '') =>
    IssueList.parse((await inject('GET', `/api/issues${q}`)).json()).items;

  it('says why a render was refused, and keeps it when problems are cleared', async () => {
    const { shot, project } = await setup();
    await inject('PATCH', `/api/shots/${shot.id}`, {
      expected_revision: shot.revision,
      duration_s: 2,
    });
    expect((await inject('POST', `/api/shots/${shot.id}/submit`, {})).statusCode).toBe(400);
    expect((await inject('POST', `/api/shots/${shot.id}/submit`, {})).statusCode).toBe(400);
    await inject('POST', '/api/problems/delete', {});

    const list = await issues();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      kind: 'render_blocked',
      code: 'BAD_DURATION',
      shot_id: shot.id,
      project_id: project.id,
      count: 2,
      known: null,
    });
    // Shots left out of a batch are counted too.
    await inject('POST', `/api/projects/${project.id}/batch/stage`, {});
    expect((await issues())[0]!.count).toBe(3);
  });

  it('groups repeats of a failed request, whatever its ids', async () => {
    await setup();
    await inject('GET', '/api/asset-builds/build_aaaaaaaaaaaaaa');
    await inject('GET', '/api/asset-builds/build_bbbbbbbbbbbbbb');
    const list = await issues();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'request_failed', code: '404', count: 2 });
    expect(list[0]!.message).toMatch(/^GET \/api\/asset-builds\/:id answered 404: /);
  });

  it('marks a pod that went away as known, and a failed render as not', async () => {
    const { shot } = await setup();
    fake!.failNext = true;
    await inject('POST', `/api/shots/${shot.id}/submit`, {});
    for (let i = 0; i < 5; i++) await round();
    fake!.down = true;
    await app.dispatcher.pingAll();
    expect((await issues()).map((i) => [i.kind, i.known]).sort()).toEqual([
      ['job_failed', null],
      ['pod_down', 'pod_away'],
    ]);
    expect((await issues('?hide_known=true')).map((i) => i.kind)).toEqual(['job_failed']);
    expect(await issues('?since=2999-01-01T00:00:00Z')).toEqual([]);
  });

  it('takes errors from the web app', async () => {
    await setup();
    const body = { message: 'TypeError: x is undefined', stack: 'at Render', path: '/render' };
    expect((await inject('POST', '/api/issues/page', body)).statusCode).toBe(204);
    expect((await issues())[0]).toMatchObject({
      kind: 'page_crash',
      code: '/render',
      detail: 'at Render',
    });
  });

  it('drops issues after 90 days', () => {
    const db = openDb(':memory:');
    recordIssue(db, { kind: 'llm_failed', message: 'old' });
    db.$client.prepare("UPDATE issues SET day = '2000-01-01'").run();
    recordIssue(db, { kind: 'llm_failed', message: 'new' });
    expect(listIssues(db).items.map((i) => i.message)).toEqual(['new']);
    db.$client.close();
  });
});

describe('log files', () => {
  it('writes a file per day and drops old ones', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'logs-'));
    writeFileSync(path.join(dir, 'studio-2000-01-01.log'), 'old\n');
    const s = new LogStream(dir, 14, null);
    await new Promise<void>((r) => s.write('{"msg":"hello"}\n', () => r()));
    await new Promise<void>((r) => s.end(() => r()));
    const today = new Date().toISOString().slice(0, 10);
    expect(readdirSync(dir)).toEqual([`studio-${today}.log`]);
    expect(readFileSync(path.join(dir, `studio-${today}.log`), 'utf8')).toBe('{"msg":"hello"}\n');
    pruneLogs(dir, 14, new Date(Date.now() + 30 * 86_400_000));
    expect(readdirSync(dir)).toEqual([]);
  });
});
