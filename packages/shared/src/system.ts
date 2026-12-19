import { z } from 'zod';
import { patchOf } from './patch.js';

// ---------- Studio settings (hardening) ----------

export const SystemSettings = z.object({
  /** A render running longer than this is stopped on its pod and marked failed. */
  render_timeout_min: z
    .number()
    .int()
    .min(5)
    .max(24 * 60)
    .default(60),
  /** How often the database is backed up while the studio runs. 0 turns automatic backups off. */
  backup_every_hours: z
    .number()
    .int()
    .min(0)
    .max(24 * 7)
    .default(6),
  /** How many automatic and manual backups to keep (upgrade backups are kept separately). */
  backups_kept: z.number().int().min(1).max(200).default(10),
});
export type SystemSettings = z.infer<typeof SystemSettings>;
export const PatchSystemSettings = patchOf(SystemSettings);
export type PatchSystemSettings = z.infer<typeof PatchSystemSettings>;

// ---------- Problems ----------

export const ProblemKind = z.enum([
  'job_failed',
  'job_lost',
  'job_timeout',
  'pod_down',
  'llm_failed',
  'backup_failed',
]);
export type ProblemKind = z.infer<typeof ProblemKind>;

/** Something that went wrong in the background, kept so the app can show it later. */
export const Problem = z.object({
  id: z.string(),
  at: z.string(),
  kind: ProblemKind,
  message: z.string(),
  job_id: z.string().nullable(),
  pod_id: z.string().nullable(),
  project_id: z.string().nullable(),
  shot_id: z.string().nullable(),
  /** The shot's code (SH03), when the problem is about a shot. */
  shot_code: z.string().nullable(),
  seen: z.boolean(),
});
export type Problem = z.infer<typeof Problem>;

export const ProblemList = z.object({ items: z.array(Problem), unseen: z.number().int() });
export type ProblemList = z.infer<typeof ProblemList>;

// ---------- Backups ----------

export const BackupReason = z.enum(['auto', 'manual', 'upgrade', 'restore']);
export type BackupReason = z.infer<typeof BackupReason>;

export const Backup = z.object({
  name: z.string(),
  reason: BackupReason,
  created_at: z.string(),
  bytes: z.number().int(),
});
export type Backup = z.infer<typeof Backup>;

export const Backups = z.object({
  /** Folder the backups are in, on this computer. */
  dir: z.string(),
  items: z.array(Backup),
  last_at: z.string().nullable(),
  next_at: z.string().nullable(),
});
export type Backups = z.infer<typeof Backups>;

/** Where the studio keeps its files, for Settings. */
export const SystemInfo = z.object({
  data_dir: z.string(),
  log_dir: z.string(),
  version: z.string(),
});
export type SystemInfo = z.infer<typeof SystemInfo>;
