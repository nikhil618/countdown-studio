import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { HealthResponse } from '@studio/shared';
import fastifyMultipart from '@fastify/multipart';
import type { Config } from './config.js';
import { backupDir, openDb, type Db } from './db/index.js';
import { BackupService } from './lib/backups.js';
import { buildMark } from './lib/build.js';
import { LogStream, REDACT } from './lib/logs.js';
import { getSystemSettings, recordProblem } from './store/system.js';
import { picturesOf } from './store/library.js';
import { recordFailedRequest } from './store/issues.js';
import { systemRoutes } from './routes/system.js';
import { BlobStore } from './lib/blobs.js';
import { Previews } from './lib/previews.js';
import { setAttachmentStore } from './lib/attachments.js';
import { HttpError } from './lib/http.js';
import { fileRoutes } from './routes/files.js';
import { libraryRoutes } from './routes/library.js';
import { importRoutes } from './routes/imports.js';
import { projectRoutes } from './routes/projects.js';
import { renderRoutes } from './routes/render.js';
import { BlockoutMaker } from './blockout/maker.js';
import { blockoutRoutes } from './routes/blockouts.js';
import { storyboardRoutes } from './routes/storyboards.js';
import { filmRoutes } from './routes/film.js';
import { shotRenderRoutes } from './routes/shotrender.js';
import { Stills } from './render/stills.js';
import { llmRoutes } from './routes/llm.js';
import { defaultClientFactory, type ClientFactory } from './llm/settings.js';
import { releaseViews } from './llm/builder.js';
import { setBuiltinPromptsDir } from './store/prompts.js';
import { Dispatcher, type DispatcherOptions } from './render/dispatcher.js';
import { ClipChecker } from './render/clipchecker.js';
import { FilmExporter } from './render/exporter.js';
import { EventHub } from './render/events.js';
import { podCounts } from './store/pods.js';
import { syncBuiltins } from './store/workflows.js';

export const VERSION = '0.0.0';

/** Largest upload accepted (images and voice references). */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export async function buildApp(
  config: Config,
  deps: {
    db?: Db;
    dispatcher?: DispatcherOptions & { autostart?: boolean };
    /** Makes Anthropic clients; tests pass a fake. */
    llm?: ClientFactory;
    /** How often GET /events looks for changes. */
    eventsMs?: number;
    /** false: no automatic backups (tests). */
    backups?: false;
    /** The long side of blockout clips in pixels; tests draw them small. */
    blockoutLong?: number;
  } = {},
): Promise<FastifyInstance> {
  const logStream =
    config.logLevel === 'silent' ? undefined : new LogStream(config.logDir, config.logKeepDays);
  const app = Fastify({
    logger: { level: config.logLevel, redact: REDACT, ...(logStream && { stream: logStream }) },
  });
  const dbFile = path.join(config.dataDir, 'studio.db');
  const db = deps.db ?? openDb(dbFile);
  const blobs = new BlobStore(path.join(config.dataDir, 'blobs'));
  setBuiltinPromptsDir(config.builtinPromptsDir);
  setAttachmentStore(blobs);
  const llm = deps.llm ?? defaultClientFactory;
  syncBuiltins(db, config.builtinWorkflowsDir, (m) => app.log.warn(m));
  const previews = new Previews(path.join(config.dataDir, 'cache', 'previews'), app.log);
  const warm = (shas?: string[]) =>
    void previews.warm(picturesOf(db, shas).map((b) => ({ ...b, file: blobs.pathOf(b.sha256) })));
  const dispatcher = new Dispatcher(db, blobs, app.log, { onOutputs: warm, ...deps.dispatcher });
  releaseViews(db);
  if (deps.dispatcher?.autostart !== false) app.addHook('onReady', async () => dispatcher.start());
  // Pictures from before there were small copies get theirs while the studio runs.
  if (deps.dispatcher?.autostart !== false) app.addHook('onReady', async () => warm());
  app.decorate('dispatcher', dispatcher);
  const events = new EventHub(db, deps.eventsMs);
  app.decorate('events', events);
  app.addHook('preClose', async () => events.close());
  const clipChecker = new ClipChecker(db, blobs, app.log, (id) => events.jobChanged(id));
  if (deps.dispatcher?.autostart !== false) app.addHook('onReady', async () => clipChecker.start());
  app.decorate('clipChecker', clipChecker);
  const exporter = new FilmExporter(db, blobs, path.join(config.dataDir, 'exports'), app.log);
  if (deps.dispatcher?.autostart !== false) app.addHook('onReady', async () => exporter.start());
  app.decorate('exporter', exporter);
  const blockouts = new BlockoutMaker(
    {
      db,
      llm,
      blobs,
      dir: path.join(config.dataDir, 'cache', 'blockouts'),
      long: deps.blockoutLong,
    },
    app.log,
  );
  app.decorate('blockouts', blockouts);
  const backups = new BackupService(
    db.$client,
    backupDir(dbFile),
    () => getSystemSettings(db),
    app.log,
    (message) => recordProblem(db, { kind: 'backup_failed', message }),
  );
  if (deps.backups !== false) app.addHook('onReady', async () => backups.start());
  app.decorate('backups', backups);
  app.addHook('onClose', async () => {
    backups.stop();
    await blockouts.stop();
    await exporter.stop();
    await clipChecker.stop();
    await dispatcher.stop();
    await previews.stop();
    if (!deps.db) db.$client.close();
  });

  app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
    const status = err.statusCode ?? 500;
    const route = req.routeOptions.url ?? req.url;
    recordFailedRequest(
      db,
      {
        method: req.method,
        route,
        shotId: route.startsWith('/api/shots/:id') ? (req.params as { id?: string }).id : undefined,
      },
      status,
      err instanceof HttpError ? err.detail : err.message,
      status >= 500 ? err.stack : undefined,
    );
    if (err instanceof HttpError) return reply.status(status).send({ detail: err.detail });
    if (status >= 500) {
      req.log.error({ err }, 'request failed');
      // `ref` matches the request id in the log file, so the full error can be found there.
      return reply
        .status(status)
        .send({ detail: 'Something went wrong in the studio.', ref: req.id });
    }
    return reply.status(status).send({ detail: err.message });
  });

  await app.register(fastifyMultipart, {
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 20 },
  });

  const webDist = config.webDist ?? path.resolve(import.meta.dirname, '../../web/dist');
  const build = buildMark(webDist);
  await app.register(
    async (api) => {
      api.get('/health', async (): Promise<HealthResponse> => ({
        ok: true,
        service: 'countdown-studio',
        version: VERSION,
        build,
        uptime_s: process.uptime(),
        pods: podCounts(db),
      }));
      await api.register(projectRoutes, { db });
      await api.register(libraryRoutes, { db, blobs, llm });
      await api.register(importRoutes, { db, blobs, previews, llm });
      await api.register(fileRoutes, { db, blobs, previews });
      await api.register(renderRoutes, { db, dispatcher, events });
      const stills = new Stills(path.join(config.dataDir, 'cache'));
      await api.register(shotRenderRoutes, { db, blobs, stills });
      await api.register(blockoutRoutes, { db, blockouts });
      await api.register(storyboardRoutes, { db, blobs, llm, kick: () => void dispatcher.tick() });
      await api.register(filmRoutes, { db, blobs, exporter, dispatcher });
      await api.register(systemRoutes, { db, blobs, backups, config, version: VERSION });
      await api.register(llmRoutes, { db, llm, kick: () => void dispatcher.tick() });
    },
    { prefix: '/api' },
  );

  // Serve the built web app at `/`, with client-side routes falling back to index.html.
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

declare module 'fastify' {
  interface FastifyInstance {
    dispatcher: Dispatcher;
    events: EventHub;
    clipChecker: ClipChecker;
    exporter: FilmExporter;
    blockouts: BlockoutMaker;
    backups: BackupService;
  }
}
