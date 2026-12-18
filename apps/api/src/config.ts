import path from 'node:path';
import { z } from 'zod';

const EnvSchema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8790),
  DATA_DIR: z.string().default('./data'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Folder for the daily log files. Defaults to `logs` in the data folder. */
  LOG_DIR: z.string().optional(),
  LOG_KEEP_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** Folder of the built web app to serve at `/`. Skipped when it doesn't exist. */
  WEB_DIST: z.string().optional(),
  /** Folder of built-in workflow files (read-only in the studio). */
  BUILTIN_WORKFLOWS_DIR: z.string().optional(),
  /** Folder of built-in system prompts, one <purpose>.md each. */
  BUILTIN_PROMPTS_DIR: z.string().optional(),
});

export type Config = {
  host: string;
  port: number;
  dataDir: string;
  logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
  logDir: string;
  logKeepDays: number;
  webDist?: string;
  builtinWorkflowsDir: string;
  builtinPromptsDir: string;
};

/**
 * Reads settings from the environment (`.env` is loaded by Node's --env-file flag).
 * Secrets such as pod passwords and LLM keys are NOT copied into Config: they are read
 * by name at the moment they are needed, see `readSecret`.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  const e = parsed.data;
  return {
    host: e.HOST,
    port: e.PORT,
    dataDir: path.resolve(e.DATA_DIR),
    logLevel: e.LOG_LEVEL,
    logDir: path.resolve(e.LOG_DIR ?? path.join(e.DATA_DIR, 'logs')),
    logKeepDays: e.LOG_KEEP_DAYS,
    webDist: e.WEB_DIST ? path.resolve(e.WEB_DIST) : undefined,
    // src/ and dist/ both sit two folders below the repo root.
    builtinWorkflowsDir: path.resolve(
      e.BUILTIN_WORKFLOWS_DIR ?? path.join(import.meta.dirname, '../../../workflows/builtin'),
    ),
    builtinPromptsDir: path.resolve(
      e.BUILTIN_PROMPTS_DIR ?? path.join(import.meta.dirname, '../../../prompts/builtin'),
    ),
  };
}

const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Reads a secret (pod password, API key) by its variable name. Returns undefined when unset. */
export function readSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name: ${name}`);
  const value = env[name];
  return value ? value : undefined;
}
