import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Anthropic from '@anthropic-ai/sdk';
import { PromptInfo, ProjectDetail, Shot } from '@studio/shared';
import { makeApp } from './helpers.js';

let app: FastifyInstance;
afterEach(async () => app?.close());

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

describe('prompts', () => {
  it('serves built-ins, saves versions, previews and resets', async () => {
    app = await makeApp();
    const list = (await inject('GET', '/api/prompts'))
      .json()
      .map((p: unknown) => PromptInfo.parse(p));
    expect(list.map((p: PromptInfo) => p.purpose)).toContain('director');
    const dir = list.find((p: PromptInfo) => p.purpose === 'director')!;
    expect(dir.active_version).toBe(0);
    expect(dir.builtin).toMatch(/\{\{project\.name\}\}/);

    const bad = await inject('POST', '/api/prompts/compaction/versions', {
      text: 'Hi {{shot.id}}',
    });
    expect(bad.json().detail.code).toBe('UNKNOWN_VARIABLE');

    const saved = PromptInfo.parse(
      (
        await inject('POST', '/api/prompts/compaction/versions', {
          text: 'Summarize {{project.name}}:\n{{chat.history}}',
        })
      ).json(),
    );
    expect(saved.active_version).toBe(1);

    const d = ProjectDetail.parse(
      (await inject('POST', '/api/projects', { name: 'Countdown', direction: 'Neon rain' })).json(),
    );
    const shot = Shot.parse(
      (
        await inject('POST', `/api/projects/${d.project.id}/shots`, {
          request_id: 'a',
          shots: [{ title: 'Kai runs', description: 'Kai runs.', duration_s: 6 }],
        })
      ).json().shots[0],
    );
    const prev = (
      await inject('POST', '/api/prompts/shot_prompt/preview', {
        project_id: d.project.id,
        shot_id: shot.id,
      })
    ).json();
    const text = prev.pieces.map((p: { text: string }) => p.text).join('');
    expect(text).toContain('shot S1-C1, which is 6 seconds long');
    expect(text).toContain('Neon rain');
    expect(
      prev.pieces.find((p: { variable: string | null }) => p.variable === 'shot.id').text,
    ).toBe('S1-C1');

    // A project override wins, and reset removes it.
    const proj = PromptInfo.parse(
      (
        await inject('POST', '/api/prompts/compaction/versions', {
          text: 'Short: {{chat.history}}',
          project_id: d.project.id,
        })
      ).json(),
    );
    expect(proj).toMatchObject({ active_version: 2, project_override: true });
    expect(
      PromptInfo.parse((await inject('GET', '/api/prompts/compaction')).json()).active_version,
    ).toBe(1);
    const reset = PromptInfo.parse(
      (await inject('POST', `/api/prompts/compaction/reset`, { project_id: d.project.id })).json(),
    );
    expect(reset).toMatchObject({ active_version: 1, project_override: false });
    const g = PromptInfo.parse((await inject('POST', '/api/prompts/compaction/reset', {})).json());
    expect(g.active_version).toBe(0);
    const use = PromptInfo.parse(
      (await inject('POST', '/api/prompts/compaction/activate', { version: 1 })).json(),
    );
    expect(use.active_text).toMatch(/^Summarize/);
  });
});

describe('cloud model', () => {
  it('saves settings and tests the connection', async () => {
    const seen: unknown[] = [];
    const fake = {
      messages: {
        create: async (body: unknown) => {
          seen.push(body);
          return { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ready' }] };
        },
      },
    } as unknown as Anthropic;
    app = await makeApp({}, { llm: () => fake });
    const s = (await inject('GET', '/api/director/model')).json();
    expect(s).toMatchObject({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      key_env: 'ANTHROPIC_API_KEY',
    });
    const put = (
      await inject('PUT', '/api/director/model', { small_model: 'claude-haiku-5-5', max_steps: 8 })
    ).json();
    expect(put).toMatchObject({ small_model: 'claude-haiku-5-5', max_steps: 8 });
    expect((await inject('PUT', '/api/director/model', { key_env: 'bad name' })).statusCode).toBe(
      422,
    );
    const t = (await inject('POST', '/api/director/model/test')).json();
    expect(t.ok).toBe(true);
    expect(seen).toHaveLength(1);
  });
});
