import { mkdir } from 'node:fs/promises';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
await mkdir(config.dataDir, { recursive: true });
const app = await buildApp(config);

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

// Write crashes to the log file before exiting, so they can be found later.
process.on('unhandledRejection', (err) => app.log.error({ err }, 'unhandled promise rejection'));
process.on('uncaughtException', (err) => {
  app.log.fatal({ err }, 'studio crashed');
  setTimeout(() => process.exit(1), 200);
});

await app.listen({ host: config.host, port: config.port });
app.log.info({ logs: config.logDir, data: config.dataDir }, 'studio ready');
