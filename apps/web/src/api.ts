import { z } from 'zod';
import {
  Asset,
  AssetDetail,
  type AssetKind,
  type CreateProjectBody,
  HealthResponse,
  ImportResult,
  type PatchAssetBody,
  type PatchProjectBody,
  Project,
  ProjectAsset,
  ProjectDetail,
} from '@studio/shared';

/** An API error carrying the server's `detail` (a string or a `{ code, message }` object). */
export class ApiError extends Error {
  constructor(
    public status: number,
    public detail: unknown,
  ) {
    super(
      typeof detail === 'string'
        ? detail
        : ((detail as { message?: string } | null)?.message ?? `Request failed (${status})`),
    );
  }
  get code(): string | undefined {
    return (this.detail as { code?: string } | null)?.code;
  }
}

async function call<T>(
  method: string,
  url: string,
  schema: { parse: (v: unknown) => T } | null,
  body?: unknown,
): Promise<T> {
  const init: RequestInit = { method, headers: { accept: 'application/json' } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
  }
  const res = await fetch(url, init);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new ApiError(res.status, (err as { detail?: unknown }).detail);
  }
  if (res.status === 204 || !schema) return undefined as T;
  return schema.parse(await res.json());
}

const upload = (fields: Record<string, string | undefined>, file: File) => {
  // Text fields must come before the file.
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.append(k, v);
  fd.append('file', file);
  return fd;
};

export const api = {
  health: () => call('GET', '/api/health', HealthResponse),

  projects: () => call('GET', '/api/projects', z.array(Project)),
  project: (id: string) => call('GET', `/api/projects/${id}`, ProjectDetail),
  createProject: (body: CreateProjectBody) => call('POST', '/api/projects', ProjectDetail, body),
  patchProject: (id: string, body: PatchProjectBody) =>
    call('PATCH', `/api/projects/${id}`, ProjectDetail, body),
  deleteProject: (id: string, confirmation: string) =>
    call('DELETE', `/api/projects/${id}`, null, { confirmation }),
  pinAsset: (projectId: string, assetId: string, version?: number) =>
    call('PUT', `/api/projects/${projectId}/assets/${assetId}`, z.array(ProjectAsset), { version }),
  unpinAsset: (projectId: string, assetId: string) =>
    call('DELETE', `/api/projects/${projectId}/assets/${assetId}`, z.array(ProjectAsset)),

  library: (q: { kind?: AssetKind; project_id?: string } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    return call('GET', `/api/library${qs.size ? `?${qs}` : ''}`, z.array(Asset));
  },
  asset: (kind: AssetKind, id: string) => call('GET', `/api/library/${kind}/${id}`, AssetDetail),
  importAsset: (fields: { kind: AssetKind; name?: string; project_id?: string }, file: File) =>
    call('POST', '/api/library/import', ImportResult, upload(fields, file)),
  patchAsset: (kind: AssetKind, id: string, body: PatchAssetBody) =>
    call('PATCH', `/api/library/${kind}/${id}`, AssetDetail, body),
  replaceAsset: (kind: AssetKind, id: string, file: File) =>
    call('POST', `/api/library/${kind}/${id}/versions`, ImportResult, upload({}, file)),
  deleteAsset: (kind: AssetKind, id: string) => call('DELETE', `/api/library/${kind}/${id}`, null),
};
