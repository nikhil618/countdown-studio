import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import {
  Backups,
  Job,
  Pod,
  ProblemList,
  ProjectDetail,
  Shot,
  SystemSettings,
} from '@studio/shared';
import { makeApp } from './helpers.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { openDb } from '../src/db/index.js';
import { backupName, listBackups, parseBackupName, pruneBackups } from '../src/lib/backups.js';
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
  const shot = Shot.parse(
    (
      await inject('POST', `/api/projects/${d.project.id}/shots`, {
        request_id: 'r1',
        shots: [{ part: 'Sewer', title: 'Run', description: 'Kai runs.', duration_s: 5 }],
      })
    ).json().shots[0],
  );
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
    expect(s).toEqual({ render_timeout_min: 60, backup_every_hours: 6, backups_kept: 10 });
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

    // Once the render is off the pod, the project and its problems go.
    await inject('POST', `/api/jobs/${job.id}/cancel`, {});
    for (let i = 0; i < 3; i++) await round();
    const del = await inject('DELETE', `/api/projects/${project.id}`, {
      confirmation: 'Countdown',
    });
    expect(del.statusCode).toBe(204);
    expect((await problems()).items).toHaveLength(0);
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
    // Undo the newest migration, as if the database came from the release before it.
    db.$client.exec(
      'ALTER TABLE asset_builds DROP COLUMN hold_views; ALTER TABLE asset_builds DROP COLUMN edit_from_current;',
    );
    db.$client.pragma('user_version = 13');
    db.$client.close();

    openDb(file).$client.close();
    const kept = listBackups(path.join(dir, 'backups'));
    expect(kept.map((b) => b.reason)).toEqual(['upgrade']);
    const old = new Database(path.join(dir, 'backups', kept[0]!.name), { readonly: true });
    expect(old.pragma('user_version', { simple: true })).toBe(13);
    old.close();

    // Opening an up-to-date database makes no copy.
    openDb(file).$client.close();
    expect(listBackups(path.join(dir, 'backups'))).toHaveLength(1);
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
