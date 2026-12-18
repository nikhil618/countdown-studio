import type Anthropic from '@anthropic-ai/sdk';

type Params = Record<string, unknown> & {
  messages: { role: string; content: unknown }[];
  system?: unknown;
  output_config?: { format?: unknown };
};
type Reply = {
  content: Record<string, unknown>[];
  stop_reason?: string;
  usage?: Partial<Anthropic.Usage>;
};

/** A stand-in Anthropic client. `script` answers each request; every request is kept. */
export function fakeLlm(script: (p: Params, n: number) => Reply | Promise<Reply>) {
  const requests: Params[] = [];
  const respond = async (p: Params) => {
    requests.push(structuredClone(p));
    const r = await script(p, requests.length - 1);
    return {
      id: `msg_${requests.length}`,
      type: 'message',
      role: 'assistant',
      model: (p.model as string) ?? 'claude-opus-5-5',
      content: r.content,
      stop_reason:
        r.stop_reason ?? (r.content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'),
      usage: { input_tokens: 100, output_tokens: 20, ...r.usage },
    };
  };
  const client = {
    messages: { create: respond },
    beta: {
      messages: {
        create: respond,
        stream: (p: Params, opts?: { signal?: AbortSignal }) => {
          const listeners: ((t: string) => void)[] = [];
          return {
            on(ev: string, cb: (t: string) => void) {
              if (ev === 'text') listeners.push(cb);
              return this;
            },
            async finalMessage() {
              if (opts?.signal?.aborted)
                throw Object.assign(new Error('aborted'), { name: 'APIUserAbortError' });
              const m = await respond(p);
              for (const b of m.content)
                if (b.type === 'text') listeners.forEach((l) => l(b.text as string));
              return m;
            },
          };
        },
      },
    },
  };
  return { client: client as unknown as Anthropic, requests };
}

/** Parses a server-sent event body into its events. */
export const sse = (body: string) =>
  body
    .split('\n\n')
    .filter((x) => x.startsWith('data: '))
    .map((x) => JSON.parse(x.slice(6)) as { type: string; [k: string]: unknown });
