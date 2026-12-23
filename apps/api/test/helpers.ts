import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export async function makeApp(
  env: Record<string, string> = {},
  deps: Parameters<typeof buildApp>[1] = {},
): Promise<FastifyInstance> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  return buildApp(
    loadConfig({
      LOG_LEVEL: 'silent',
      DATA_DIR: dataDir,
      WEB_DIST: '/nonexistent',
      BUILTIN_WORKFLOWS_DIR: '/nonexistent',
      ...env,
    }),
    // Tests drive the dispatcher by hand with tick().
    { dispatcher: { autostart: false }, backups: false, ...deps },
  );
}

/** Builds a multipart body: text fields first, then one file. */
export function multipart(
  fields: Record<string, string>,
  file: { name: string; type: string; data: Buffer },
) {
  const boundary = '----studio' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
    ),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return {
    payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/** A tiny valid PNG; `seed` changes its bytes so each call can be a different file. */
export function png(seed = 0): Buffer {
  const base = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  return Buffer.concat([base, Buffer.from([seed])]);
}

/** Saves a short H3 prompt on a shot, which a render needs. Tag every picture the shot loads. */
export async function writePrompt(app: FastifyInstance, shotId: string, action: string) {
  const url = `/api/shots/${shotId}`;
  const { revision } = (await app.inject({ method: 'GET', url })).json() as { revision: number };
  const r = await app.inject({
    method: 'PATCH',
    url,
    payload: { expected_revision: revision, prompt_sections: { identity: '', action } },
  });
  if (r.statusCode !== 200) throw new Error(r.body);
  return r.json() as unknown;
}
