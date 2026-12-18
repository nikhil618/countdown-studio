/**
 * Puts a database backup back in place. Run it with the studio stopped:
 *   pnpm --filter @studio/api restore            lists the backups
 *   pnpm --filter @studio/api restore <name>     restores one (the current database is backed up first)
 */
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { loadConfig } from './config.js';
import { backupDir } from './db/index.js';
import { backupDatabase, listBackups } from './lib/backups.js';

const config = loadConfig();
const dbFile = path.join(config.dataDir, 'studio.db');
const dir = backupDir(dbFile);
const name = process.argv[2];

const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;

if (!name) {
  const list = listBackups(dir);
  if (list.length === 0) console.log(`No backups yet in ${dir}`);
  else {
    console.log(`Backups in ${dir}, newest first:\n`);
    for (const b of list) console.log(`  ${b.name}  (${b.reason}, ${mb(b.bytes)})`);
    console.log('\nRestore one with: pnpm --filter @studio/api restore <name>');
  }
  process.exit(0);
}

const source = path.join(dir, path.basename(name));
if (!existsSync(source)) {
  console.error(`No backup named ${name} in ${dir}. Run the command without a name to list them.`);
  process.exit(1);
}

const running = await fetch(`http://${config.host}:${config.port}/api/health`, {
  signal: AbortSignal.timeout(1500),
})
  .then(() => true)
  .catch(() => false);
if (running) {
  console.error('The studio is running. Stop it first, then run this again.');
  process.exit(1);
}

if (existsSync(dbFile)) {
  const current = new Database(dbFile);
  const kept = await backupDatabase(current, dir, 'restore');
  current.close();
  console.log(`Saved the current database as ${kept.name}`);
}
for (const extra of ['-wal', '-shm']) rmSync(dbFile + extra, { force: true });
copyFileSync(source, dbFile);
console.log(`Restored ${path.basename(source)}. Start the studio to use it.`);
