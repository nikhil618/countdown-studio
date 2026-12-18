import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { HealthResponse } from '@studio/shared';
import type { Config } from './config.js';

export const VERSION = '0.0.0';

export async function buildApp(config: Config): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel },
  });

  app.setErrorHandler((err: FastifyError, _req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    void reply
      .status(status)
      .send({ detail: status >= 500 ? 'Internal server error' : err.message });
  });

  await app.register(
    async (api) => {
      api.get('/health', async (): Promise<HealthResponse> => ({
        ok: true,
        service: 'countdown-studio',
        version: VERSION,
        uptime_s: process.uptime(),
        pods: { total: 0, working: 0 },
      }));
    },
    { prefix: '/api' },
  );

  // Serve the built web app at `/`, with client-side routes falling back to index.html.
  const webDist = config.webDist ?? path.resolve(import.meta.dirname, '../../web/dist');
  if (existsSync(path.join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.status(404).send({ detail: 'Not found' });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send({ detail: 'Not found' }));
  }

  return app;
}
