import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';
import { MIGRATIONS } from './migrations.js';
import { backupBeforeUpgrade } from '../lib/backups.js';

/** Backups live in a `backups` folder beside the database. */
export const backupDir = (dbFile: string) => path.join(path.dirname(dbFile), 'backups');

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

/** Opens (or creates) the studio database and brings its schema up to date. */
export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  migrate(sqlite, file);
  return drizzle(sqlite, { schema }) as Db;
}

function migrate(sqlite: Database.Database, file: string) {
  const current = sqlite.pragma('user_version', { simple: true }) as number;
  if (current > MIGRATIONS.length) {
    throw new Error(`Database is from a newer version (schema ${current}); update the app.`);
  }
  // An existing database about to change shape: keep a copy of it as it was.
  if (current > 0 && current < MIGRATIONS.length && file !== ':memory:') {
    backupBeforeUpgrade(sqlite, file, backupDir(file));
  }
  for (let i = current; i < MIGRATIONS.length; i++) {
    sqlite.transaction(() => {
      sqlite.exec(MIGRATIONS[i]!);
      sqlite.pragma(`user_version = ${i + 1}`);
    })();
  }
}

export { schema };
