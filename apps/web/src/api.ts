import { HealthResponse } from '@studio/shared';

/** Fetches a JSON route and validates it against its shared zod schema. */
async function getJson<T>(url: string, schema: { parse: (v: unknown) => T }): Promise<T> {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return schema.parse(await res.json());
}

export const api = {
  health: () => getJson('/api/health', HealthResponse),
};
