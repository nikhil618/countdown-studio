import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { LlmSettings } from '@studio/shared';
import { openDb } from '../src/db/index.js';
import { callModel } from '../src/llm/call.js';
import { makeClient } from '../src/llm/settings.js';
import { makeApp } from './helpers.js';

type Seen = {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> & { model?: string; stream?: boolean };
};

/** A fake OpenRouter Messages endpoint: answers JSON, or a short event stream when asked to stream. */
async function fakeOpenRouter() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = (raw ? JSON.parse(raw) : {}) as Seen['body'];
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const message = {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [] as unknown[],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 0 },
      };
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ...message,
            content: [{ type: 'text', text: 'ready' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 1 },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send('message_start', { type: 'message_start', message });
      send('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      });
      send('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'hello' },
      });
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 3 },
      });
      send('message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return { seen, url, close: () => new Promise((r) => server.close(r)) };
}

const ENV = { OPENROUTER_API_KEY: 'or-test-key', ANTHROPIC_API_KEY: 'must-not-leak' };
const OR = LlmSettings.parse({
  provider: 'openrouter',
  model: 'anthropic/claude-opus-5.5',
  key_env: 'OPENROUTER_API_KEY',
});

let app: FastifyInstance | undefined;
let fake: Awaited<ReturnType<typeof fakeOpenRouter>> | undefined;
afterEach(async () => {
  await app?.close();
  await fake?.close();
  app = fake = undefined;
});

describe('OpenRouter provider', () => {
  it('switching provider moves to its own model names and key', async () => {
    app = await makeApp();
    const put = (body: object) =>
      app!
        .inject({ method: 'PUT', url: '/api/director/model', payload: body })
        .then((r) => r.json());
    await put({ small_model: 'claude-haiku-5-5' });
    expect(await put({ provider: 'openrouter' })).toMatchObject({
      provider: 'openrouter',
      model: 'anthropic/claude-opus-5.5',
      small_model: 'same',
      key_env: 'OPENROUTER_API_KEY',
    });
    // Changing one field leaves the others alone.
    expect(await put({ effort: 'low' })).toMatchObject({
      effort: 'low',
      model: 'anthropic/claude-opus-5.5',
      key_env: 'OPENROUTER_API_KEY',
    });
    // A typed model name is kept as is; naming the model with the switch wins over the default.
    expect(await put({ model: 'openai/gpt-6' })).toMatchObject({ model: 'openai/gpt-6' });
    expect(await put({ provider: 'anthropic' })).toMatchObject({
      model: 'claude-opus-5-5',
      key_env: 'ANTHROPIC_API_KEY',
    });
    expect(
      await put({ provider: 'openrouter', model: 'anthropic/claude-sonnet-5.5' }),
    ).toMatchObject({ model: 'anthropic/claude-sonnet-5.5', key_env: 'OPENROUTER_API_KEY' });
  });

  it('Test the connection sends the key as a bearer token to the Messages endpoint', async () => {
    fake = await fakeOpenRouter();
    const url = fake.url;
    app = await makeApp({}, { llm: (s) => makeClient(s, { env: ENV, openrouterBaseUrl: url }) });
    await app.inject({
      method: 'PUT',
      url: '/api/director/model',
      payload: { provider: 'openrouter' },
    });
    const t = (await app.inject({ method: 'POST', url: '/api/director/model/test' })).json();
    expect(t).toMatchObject({ ok: true, model: 'anthropic/claude-opus-5.5' });
    const req = fake.seen[0]!;
    expect(req.url).toBe('/api/v1/messages');
    expect(req.headers.authorization).toBe('Bearer or-test-key');
    expect(req.headers['x-api-key']).toBeUndefined();
    expect(req.body.model).toBe('anthropic/claude-opus-5.5');
  });

  it('model calls stream through OpenRouter without Anthropic-only fallbacks', async () => {
    fake = await fakeOpenRouter();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'studio-or-'));
    const db = openDb(path.join(dir, 'studio.db'));
    const url = fake.url;
    let text = '';
    const msg = await callModel(
      {
        db,
        llm: (s) => makeClient(s, { env: ENV, openrouterBaseUrl: url }),
        settings: OR,
        purpose: 'director',
        promptVersion: 0,
        onText: (t) => (text += t),
      },
      { max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] },
    );
    db.$client.close();
    expect(text).toBe('hello');
    expect(msg.usage.output_tokens).toBe(3);
    const req = fake.seen[0]!;
    expect(req.url).toMatch(/^\/api\/v1\/messages/);
    expect(req.headers.authorization).toBe('Bearer or-test-key');
    expect(req.headers['x-api-key']).toBeUndefined();
    expect(req.headers['anthropic-beta']).toBeUndefined();
    expect(req.body).toMatchObject({
      model: 'anthropic/claude-opus-5.5',
      stream: true,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      cache_control: { type: 'ephemeral' },
    });
    expect(req.body.fallbacks).toBeUndefined();
  });

  it('needs a key name and a key', () => {
    expect(() => makeClient({ ...OR, key_env: '' }, { env: ENV })).toThrow(/needs a key name/);
    expect(() => makeClient(OR, { env: {} })).toThrow(/OPENROUTER_API_KEY is not set/);
  });
});
