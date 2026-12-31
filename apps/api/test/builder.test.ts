import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AssetBuild, AssetDetail, ProjectDetail, WorkflowDetail } from '@studio/shared';
import { fakeLlm } from './fake-llm.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp, multipart, png } from './helpers.js';

let app: FastifyInstance;
let pod: FakeComfy | undefined;
afterEach(async () => {
  await app?.close();
  await pod?.close();
  pod = undefined;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function settleAll() {
  for (let i = 0; i < 40; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  }
}

describe('asset builder', () => {
  it('makes options, accepts a look, makes views and saves to the library', async () => {
    const fake = fakeLlm((p) => {
      const last = JSON.stringify(p.messages.at(-1)!.content);
      if (last.includes('yellow raincoat'))
        return {
          content: [
            { type: 'text', text: 'Making a first round.' },
            {
              type: 'tool_use',
              id: 'a',
              name: 'make_looks',
              input: { prompt: 'A boy in a yellow raincoat, plain background', note: 'First idea' },
            },
            {
              type: 'tool_use',
              id: 'b',
              name: 'set_words',
              input: { words: 'Kai, 12, yellow raincoat' },
            },
          ],
        };
      if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Pick one.' }] };
      return { content: [{ type: 'text', text: 'Hm.' }] };
    });
    app = await makeApp({}, { llm: () => fake.client });
    process.env.TEST_POD_PASSWORD = 'sesame';
    pod = await startFakeComfy({ password: 'sesame' });
    pod.ext = 'png';
    pod.pollsToFinish = 0;
    await inject('POST', '/api/pods', {
      name: 'Pod',
      url: pod.url,
      username: 'studio',
      password_env: 'TEST_POD_PASSWORD',
      max_concurrent: 4,
    });
    const d = ProjectDetail.parse(
      (await inject('POST', '/api/projects', { name: 'Countdown' })).json(),
    );
    const pid = d.project.id;

    let b = AssetBuild.parse(
      (
        await inject('POST', '/api/asset-builds', {
          hold_views: true,
          kind: 'character',
          name: 'Kai',
          project_id: pid,
        })
      ).json(),
    );
    // A reference picture goes with the first message.
    const ref = (
      await app.inject({
        method: 'POST',
        url: '/api/attachments',
        ...multipart({}, { name: 'ref.png', type: 'image/png', data: png(3) }),
      })
    ).json() as { sha256: string };
    const noWf = await inject('POST', `/api/asset-builds/${b.id}/messages`, {
      text: 'A yellow raincoat boy',
      attachments: [{ sha256: ref.sha256, name: 'ref.png', mime: 'image/png' }],
    });
    expect(noWf.statusCode).toBe(200); // The model said "Hm."
    expect(AssetBuild.parse(noWf.json()).chat.find((m) => m.you)!.attachments![0]!.name).toBe(
      'ref.png',
    );
    // The picture reaches the model as an image, not as the stored reference.
    const first = JSON.stringify(fake.requests[0]!.messages[0]!.content);
    expect(first).toContain('"type":"image"');
    expect(first).not.toContain('"type":"attachment"');

    const wf = WorkflowDetail.parse(
      (
        await inject('POST', '/api/workflows', {
          name: 'Character',
          purpose: 'character',
          graph: SAMPLE_GRAPH,
        })
      ).json(),
    );
    await inject('PUT', '/api/workflow-defaults', { purpose: 'character', workflow_id: wf.id });

    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${b.id}/messages`, {
          text: 'Kai in a yellow raincoat',
        })
      ).json(),
    );
    expect(b.exact_words).toBe('Kai, 12, yellow raincoat');
    expect(b.rounds).toHaveLength(1);
    expect(b.chat.map((m) => m.text)).toContain('Pick one.');
    expect(b.chat.some((m) => m.round === 0)).toBe(true);
    expect(fake.requests.at(-2)!.system).toContain('You design one character');

    await settleAll();
    b = AssetBuild.parse((await inject('GET', `/api/asset-builds/${b.id}`)).json());
    expect(b.rounds[0]!.options.map((o) => o.status)).toEqual(['ready', 'ready', 'ready', 'ready']);

    const early = await inject('POST', `/api/asset-builds/${b.id}/save`, {});
    expect(early.json().detail.code).toBe('BUILD_NOT_READY');

    const pick = b.rounds[0]!.options[1]!.job_id;
    b = AssetBuild.parse(
      (await inject('POST', `/api/asset-builds/${b.id}/look`, { job_id: pick })).json(),
    );
    expect(b.views.map((v) => v.name)).toEqual(['Front', 'Side', 'Back', 'Face']);
    await settleAll();
    // Views start from the accepted look, uploaded to the pod once for all four.
    expect(pod.uploads).toHaveLength(1);
    expect(pod.prompts.at(-1)!.graph['2']!.inputs.text).toContain(
      'Same character as the reference picture',
    );

    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${b.id}/views/Face/retry`, { note: 'Smile' })
      ).json(),
    );
    expect(b.views.find((v) => v.name === 'Face')!.status).toBe('waiting');
    await settleAll();
    b = AssetBuild.parse(
      (await inject('POST', `/api/asset-builds/${b.id}/views/all/accept`)).json(),
    );
    expect(b.views.every((v) => v.accepted)).toBe(true);

    const saved = await inject('POST', `/api/asset-builds/${b.id}/save`, { add_to_project: true });
    expect(saved.statusCode).toBe(200);
    const asset = AssetDetail.parse(saved.json().asset);
    expect(asset).toMatchObject({
      name: 'Kai',
      kind: 'character',
      exact_words: 'Kai, 12, yellow raincoat',
    });
    expect(asset.latest.views.map((v) => v.name)).toEqual(['Front', 'Side', 'Back', 'Face']);
    expect(asset.projects).toEqual([{ project_id: pid, version: 1 }]);
    expect(AssetBuild.parse(saved.json().build).saved_asset_id).toBe(asset.id);

    // Editing makes a new version from the old picture.
    const edit = AssetBuild.parse(
      (
        await inject('POST', '/api/asset-builds', {
          hold_views: true,
          kind: 'character',
          edit_asset_id: asset.id,
        })
      ).json(),
    );
    expect(edit).toMatchObject({ name: 'Kai', exact_words: 'Kai, 12, yellow raincoat' });
    expect(edit.chat[0]!.text).toContain('This is Kai as it is now');
    delete process.env.TEST_POD_PASSWORD;
  });
});
