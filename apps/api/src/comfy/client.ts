import type { Readable } from 'node:stream';
import { Readable as NodeReadable } from 'node:stream';
import type { ComfyGraph } from './graph.js';
import { SAVE_ID } from './joins.js';

export type PodAuth =
  | { kind: 'none' }
  | { kind: 'basic'; username: string; password: string }
  | { kind: 'bearer'; token: string };

export type HistoryFile = { filename: string; subfolder: string; type: string };
export type HistoryEntry = {
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: [string, Record<string, unknown>][];
  };
  outputs?: Record<string, Record<string, unknown>>;
};

export class ComfyError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

/** Minimal client for ComfyUI's HTTP API on one pod. */
export class ComfyClient {
  private base: string;
  constructor(
    baseUrl: string,
    private auth: PodAuth,
    private timeoutMs = 30_000,
  ) {
    this.base = baseUrl.replace(/\/+$/, '');
  }

  private headers(extra: Record<string, string> = {}) {
    const h: Record<string, string> = { ...extra };
    if (this.auth.kind === 'basic')
      h.authorization =
        'Basic ' + Buffer.from(`${this.auth.username}:${this.auth.password}`).toString('base64');
    if (this.auth.kind === 'bearer') h.authorization = `Bearer ${this.auth.token}`;
    return h;
  }

  private async req(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        ...init,
        headers: this.headers(init.headers as Record<string, string>),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ComfyError(`Could not reach the pod: ${(e as Error).message}`);
    }
    if (res.status === 401 || res.status === 403)
      throw new ComfyError('The pod refused the password', res.status);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ComfyError(
        `The pod answered ${res.status}${text ? `: ${text.slice(0, 500)}` : ''}`,
        res.status,
      );
    }
    return res;
  }

  async systemStats(): Promise<{
    system?: Record<string, unknown>;
    devices?: { name?: string; vram_total?: number; vram_free?: number }[];
  }> {
    return (await this.req('/system_stats')).json() as never;
  }

  /** Every node class the pod has, with input definitions (combo lists name the installed models). */
  async objectInfo(): Promise<
    Record<
      string,
      { input?: { required?: Record<string, unknown[]>; optional?: Record<string, unknown[]> } }
    >
  > {
    return (await this.req('/object_info')).json() as never;
  }

  async uploadImage(name: string, data: Buffer, mime: string): Promise<string> {
    const fd = new FormData();
    fd.append('image', new Blob([new Uint8Array(data)], { type: mime }), name);
    fd.append('overwrite', 'true');
    fd.append('subfolder', 'studio');
    // Uploads can be large (voice clips, big pictures): allow more time than other calls.
    const long = new ComfyClient(this.base, this.auth, Math.max(this.timeoutMs, 5 * 60_000));
    const r = (await (await long.req('/upload/image', { method: 'POST', body: fd })).json()) as {
      name: string;
      subfolder?: string;
    };
    return r.subfolder ? `${r.subfolder}/${r.name}` : r.name;
  }

  async queuePrompt(graph: ComfyGraph, clientId: string): Promise<string> {
    const res = await this.req('/prompt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
    }).catch(async (e: ComfyError) => {
      throw e;
    });
    const body = (await res.json()) as {
      prompt_id?: string;
      error?: unknown;
      node_errors?: unknown;
    };
    if (!body.prompt_id)
      throw new ComfyError(
        `ComfyUI refused the workflow: ${JSON.stringify(body.error ?? body.node_errors)}`,
      );
    return body.prompt_id;
  }

  async history(promptId: string): Promise<HistoryEntry | undefined> {
    const body = (await (
      await this.req(`/history/${encodeURIComponent(promptId)}`)
    ).json()) as Record<string, HistoryEntry>;
    return body[promptId];
  }

  async queue(): Promise<{ running: string[]; pending: string[] }> {
    const q = (await (await this.req('/queue')).json()) as {
      queue_running?: unknown[][];
      queue_pending?: unknown[][];
    };
    const ids = (l?: unknown[][]) => (l ?? []).map((x) => String(x[1]));
    return { running: ids(q.queue_running), pending: ids(q.queue_pending) };
  }

  /** Stops a prompt: removes it from the queue, or interrupts it if it is the one running. */
  async cancel(promptId: string): Promise<void> {
    const q = await this.queue();
    if (q.pending.includes(promptId)) {
      await this.req('/queue', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delete: [promptId] }),
      });
    } else if (q.running.includes(promptId)) {
      await this.req('/interrupt', { method: 'POST' });
    }
  }

  async view(f: HistoryFile): Promise<{ stream: Readable; mime: string }> {
    const qs = new URLSearchParams({
      filename: f.filename,
      subfolder: f.subfolder ?? '',
      type: f.type ?? 'output',
    });
    const res = await new ComfyClient(this.base, this.auth, 10 * 60_000).req(`/view?${qs}`);
    if (!res.body) throw new ComfyError('Empty file from the pod');
    return {
      stream: NodeReadable.fromWeb(res.body as import('node:stream/web').ReadableStream),
      mime: res.headers.get('content-type')?.split(';')[0] ?? 'application/octet-stream',
    };
  }
}

/** Files a finished prompt produced, from its output node first. */
/**
 * The files a finished prompt saved. With named outputs, only those nodes' files, each tagged
 * with its name; otherwise the output node's files (or every node's, if it saved none).
 */
export function outputFiles(
  h: HistoryEntry,
  outputNodeId: string | null,
  named: { node_id: string; name: string }[] = [],
): (HistoryFile & { name: string | null })[] {
  const outputs = h.outputs ?? {};
  const order: { id: string; name: string | null }[] = named.length
    ? named.map((o) => ({ id: o.node_id, name: o.name }))
    : (outputNodeId && outputs[outputNodeId] ? [outputNodeId] : Object.keys(outputs)).map((id) => ({
        id,
        name: null,
      }));
  const files: (HistoryFile & { name: string | null })[] = [];
  for (const { id, name } of order) {
    for (const key of ['videos', 'gifs', 'images', 'audio']) {
      const list = outputs[id]?.[key];
      if (Array.isArray(list))
        for (const f of list as HistoryFile[])
          if (f?.filename && f.type !== 'temp') files.push({ ...f, name });
    }
  }
  return files;
}

/** The take data the studio's own node saved, if the workflow had it. */
export const savedTake = (h: HistoryEntry) =>
  (h.outputs?.[SAVE_ID]?.latents as HistoryFile[] | undefined)?.[0];

/** The error ComfyUI reported for a failed prompt, if any. */
export function historyError(h: HistoryEntry): string | undefined {
  if (h.status?.status_str !== 'error') return undefined;
  const msg = h.status.messages?.find(([k]) => k === 'execution_error')?.[1];
  return msg
    ? `${msg.node_type ?? 'Node'} ${msg.node_id ?? ''}: ${msg.exception_message ?? 'failed'}`.trim()
    : 'ComfyUI reported an error';
}
