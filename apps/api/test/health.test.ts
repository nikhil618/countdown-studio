import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthResponse } from '@studio/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { buildMark } from '../src/lib/build.js';
import { loadConfig } from '../src/config.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function make(webDist?: string) {
  const config = loadConfig({ LOG_LEVEL: 'silent', WEB_DIST: webDist ?? '/nonexistent' });
  app = await buildApp(config);
  return app;
}

describe('GET /api/health', () => {
  it('returns a valid health body', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(HealthResponse.parse(res.json())).toMatchObject({ ok: true, build: expect.any(String) });
  });

  it('marks the build, so open pages can tell it was updated', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'build-'));
    const self = path.join(dir, 'server.js');
    await writeFile(self, 'one');
    const first = buildMark(dir, self);
    expect(buildMark(dir, self)).toBe(first);
    await writeFile(path.join(dir, 'index.html'), 'new pages');
    const second = buildMark(dir, self);
    expect(second).not.toBe(first);
    await writeFile(self, 'two');
    expect(buildMark(dir, self)).not.toBe(second);
  });

  it('returns a JSON 404 for unknown API routes', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Not found' });
  });
});

describe('web app serving', () => {
  it('serves index.html for client-side routes when a build exists', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'web-'));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>studio</title>');
    const server = await make(dir);
    const res = await server.inject({ method: 'GET', url: '/direct/S4-C1' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<title>studio</title>');
    const api = await server.inject({ method: 'GET', url: '/api/nope' });
    expect(api.statusCode).toBe(404);
  });
});
