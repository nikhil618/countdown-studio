import { sqliteTable, text, integer, real, primaryKey, index } from 'drizzle-orm/sqlite-core';

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  story: text('story').notNull().default(''),
  direction: text('direction').notNull().default(''),
  frameShape: text('frame_shape').notNull().default('16:9'),
  revision: integer('revision').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const shots = sqliteTable(
  'shots',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    part: text('part').notNull().default(''),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    durationS: real('duration_s').notNull().default(5),
    status: text('status').notNull().default('draft'),
    promptSections: text('prompt_sections', { mode: 'json' }).$type<Record<
      string,
      string
    > | null>(),
    revision: integer('revision').notNull().default(1),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('shots_project').on(t.projectId, t.position)],
);

export const blobs = sqliteTable('blobs', {
  sha256: text('sha256').primaryKey(),
  mime: text('mime').notNull(),
  bytes: integer('bytes').notNull(),
  createdAt: text('created_at').notNull(),
});

export const assets = sqliteTable('assets', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  notes: text('notes').notNull().default(''),
  exactWords: text('exact_words').notNull().default(''),
  currentVersion: integer('current_version').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const assetVersions = sqliteTable(
  'asset_versions',
  {
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    sha256: text('sha256')
      .notNull()
      .references(() => blobs.sha256),
    filename: text('filename').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.assetId, t.version] }),
    index('asset_versions_sha').on(t.sha256),
  ],
);

export const projectAssets = sqliteTable(
  'project_assets',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.assetId] })],
);

export const shotRefs = sqliteTable(
  'shot_refs',
  {
    shotId: text('shot_id')
      .notNull()
      .references(() => shots.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id),
    role: text('role').notNull(),
  },
  (t) => [primaryKey({ columns: [t.shotId, t.position] }), index('shot_refs_asset').on(t.assetId)],
);

export const idempotency = sqliteTable('idempotency', {
  key: text('key').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  response: text('response', { mode: 'json' }).notNull(),
  createdAt: text('created_at').notNull(),
});
