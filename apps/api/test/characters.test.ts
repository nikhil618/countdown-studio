import os from 'node:os';
import path from 'node:path';
import { copyFile, mkdtemp } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  BUILD_VIEWS,
  AssetBuild,
  AssetDetail,
  Job,
  ProjectDetail,
  QueueGroup,
  WorkflowDetail,
  WorkflowFamily,
  purposeKind,
} from '@studio/shared';
import { asGraph } from '../src/comfy/graph.js';
import { Mapping, checkMapping } from '../src/comfy/mapping.js';
import { podsForGroup, type PodLoad } from '../src/store/queue.js';
import { viewPrompt } from '../src/llm/builder.js';
import { fakeLlm } from './fake-llm.js';
import { SAMPLE_GRAPH, startFakeComfy, type FakeComfy } from './fake-comfy.js';
import { makeApp } from './helpers.js';

const H3_IMAGE = 'minimax_h3_image_pruned_int8_convrot.safetensors';
const BUILTINS = path.resolve(import.meta.dirname, '../../../workflows/builtin');

let app: FastifyInstance;
let pod: FakeComfy | undefined;
afterEach(async () => {
  await app?.close();
  await pod?.close();
  pod = undefined;
  delete process.env.TEST_POD_PASSWORD;
});

const inject = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, payload: payload as object });

async function settleAll() {
  for (let i = 0; i < 40; i++) {
    await app.dispatcher.tick();
    await app.dispatcher.idle();
  }
}

/** Every node class the built-in workflows use (all core ComfyUI nodes). */
function builtinClasses(): string[] {
  const classes = new Set<string>();
  for (const f of readdirSync(BUILTINS).filter((x) => x.endsWith('.json'))) {
    const g = JSON.parse(readFileSync(path.join(BUILTINS, f), 'utf8')).graph;
    for (const n of Object.values(g) as { class_type: string }[]) classes.add(n.class_type);
  }
  return [...classes];
}

async function addPod(classes: string[]) {
  process.env.TEST_POD_PASSWORD = 'sesame';
  pod = await startFakeComfy({ password: 'sesame' });
  pod.ext = 'png';
  pod.pollsToFinish = 0;
  pod.classes = classes;
  pod.pngFor = (f) => Buffer.from(`png ${f}`);
  await inject('POST', '/api/pods', {
    name: 'Pod 5090',
    url: pod.url,
    username: 'studio',
    password_env: 'TEST_POD_PASSWORD',
    max_concurrent: 4,
  });
}

describe('built-in picture workflows', () => {
  it('ship as valid, ready mappings with only core nodes', () => {
    const files = readdirSync(BUILTINS).filter((x) => x.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      const raw = JSON.parse(readFileSync(path.join(BUILTINS, f), 'utf8'));
      const graph = asGraph(raw.graph);
      const m = Mapping.parse(raw.mapping);
      expect(checkMapping(m, graph, purposeKind(raw.purpose)), f).toEqual([]);
      // Every link points at a node that exists.
      for (const n of Object.values(graph))
        for (const v of Object.values(n.inputs))
          if (Array.isArray(v) && typeof v[0] === 'string') expect(graph[v[0]], f).toBeDefined();
    }
    expect(builtinClasses().some((c) => /KJ|VHS|CR /.test(c))).toBe(false);
  });

  it('build a character: grouped jobs wait for a pod, then a look, a turnaround and a bust', async () => {
    const fake = fakeLlm((p) => {
      const last = JSON.stringify(p.messages.at(-1)!.content);
      if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Pick one.' }] };
      return {
        content: [
          {
            type: 'tool_use',
            id: 'a',
            name: 'make_looks',
            input: {
              prompt: 'A 12-year-old boy in a yellow raincoat and red rubber boots, no hat',
              note: 'First idea',
              description: {
                identity: '12-year-old boy, curious',
                outfit: 'Yellow raincoat over a grey hoodie',
                footwear: 'Red rubber boots',
                headwear: 'None',
              },
            },
          },
        ],
      };
    });
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });

    const defaults = (await inject('GET', '/api/workflow-defaults')).json();
    const fams = (await inject('GET', '/api/workflows'))
      .json()
      .map((f: unknown) => WorkflowFamily.parse(f));
    const look = fams.find(
      (f: WorkflowFamily) => f.purpose === 'character' && !f.name.includes('LoRA'),
    )!;
    const sheet = fams.find((f: WorkflowFamily) => f.purpose === 'character_views')!;
    expect(defaults.character).toBe(look.live.id);
    expect(defaults.character_views).toBe(sheet.live.id);
    expect(sheet.live.mapping_problems).toEqual([]);

    const pid = ProjectDetail.parse(
      (await inject('POST', '/api/projects', { name: 'Countdown' })).json(),
    ).project.id;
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
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${b.id}/messages`, {
          text: 'Kai in a yellow raincoat',
        })
      ).json(),
    );
    expect(b.description).toBe(
      'Identity: 12-year-old boy, curious\nOutfit: Yellow raincoat over a grey hoodie\nFootwear: Red rubber boots\nHeadwear: None',
    );

    // No pod yet: the options wait, grouped by the models they need.
    await settleAll();
    b = AssetBuild.parse((await inject('GET', `/api/asset-builds/${b.id}`)).json());
    expect(b.rounds[0]!.options.map((o) => o.status)).toEqual([
      'waiting',
      'waiting',
      'waiting',
      'waiting',
    ]);
    const groups = (await inject('GET', '/api/queue/groups'))
      .json()
      .map((g: unknown) => QueueGroup.parse(g));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      queued: 4,
      staged: 0,
      models: [
        'minimax_h3_image_pruned_int8_convrot.safetensors',
        'minimax_h3_image_vae_fp16.safetensors',
        'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
      ],
      pods: [],
    });

    // A pod comes up with the nodes: the group goes out.
    await addPod(builtinClasses());
    await settleAll();
    b = AssetBuild.parse((await inject('GET', `/api/asset-builds/${b.id}`)).json());
    expect(b.rounds[0]!.options.map((o) => o.status)).toEqual(['ready', 'ready', 'ready', 'ready']);
    const lookGraph = pod!.prompts[0]!.graph;
    expect(lookGraph['4']!.inputs.string_a).toBe(
      'A 12-year-old boy in a yellow raincoat and red rubber boots, no hat',
    );
    expect(lookGraph['5']!.inputs).toMatchObject({ width: 3552, height: 4736 });
    expect(lookGraph['7']!.inputs).toMatchObject({ steps: 6, cfg: 1 });

    // The full sheet is lined up by itself; ask for the workflow's other views too.
    expect(b.views.map((v) => v.name)).toEqual(['Full sheet']);
    for (const name of ['Turnaround', 'Bust', 'Face'])
      await inject('POST', `/api/asset-builds/${b.id}/views`, { name });

    // Accepting a look makes one job per view; each runs only its own pass of the sheet.
    const pick = b.rounds[0]!.options[2]!.job_id;
    b = AssetBuild.parse(
      (await inject('POST', `/api/asset-builds/${b.id}/look`, { job_id: pick })).json(),
    );
    expect(b.views.map((v) => v.name)).toEqual(['Turnaround', 'Bust', 'Face', 'Full sheet']);
    expect(new Set(b.views.map((v) => v.job_id)).size).toBe(4);
    const sent = pod!.prompts.length;
    await settleAll();
    b = AssetBuild.parse((await inject('GET', `/api/asset-builds/${b.id}`)).json());
    expect(b.views.map((v) => v.status)).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(new Set(b.views.map((v) => v.url)).size).toBe(4);
    const graphs = pod!.prompts.slice(sent).map((p) => p.graph);
    expect(graphs).toHaveLength(4);
    const saves = (g: (typeof graphs)[number]) =>
      Object.entries(g)
        .filter(([, n]) => n.class_type === 'SaveImage')
        .map(([id]) => id);
    expect(graphs.map(saves).sort()).toEqual([['16'], ['18'], ['33'], ['39']]);
    const sheetGraph = graphs[0]!;
    expect(sheetGraph['9']!.inputs.string_b).toContain('yellow raincoat');
    expect(sheetGraph['8']).toBeUndefined(); // no face reference: the optional slot goes
    expect(sheetGraph['10']!.inputs['images.image_1']).toEqual(['7', 0]);
    expect(sheetGraph['10']!.inputs['images.image_2']).toBeUndefined();
    expect(sheetGraph['7']!.inputs.image).toMatch(/\.png$/);
    for (const [i, name] of ['turnaround', 'bust', 'face', 'full_sheet'].entries()) {
      const job = Job.parse((await inject('GET', `/api/jobs/${b.views[i]!.job_id}`)).json());
      expect(job.outputs.map((o) => o.name)).toEqual([name]);
    }

    // Remaking one view makes only that view again.
    const before = b.views.map((v) => v.job_id);
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${b.id}/views/Bust/retry`, {
          note: 'Hood down',
        })
      ).json(),
    );
    expect(b.views.map((v) => v.status)).toEqual(['ready', 'waiting', 'ready', 'ready']);
    expect(b.views[0]!.job_id).toBe(before[0]);
    expect(b.views[2]!.job_id).toBe(before[2]);
    await settleAll();
    const again = pod!.prompts.at(-1)!.graph;
    expect(again['19']!.inputs.string_b).toContain('Hood down');
    expect(saves(again)).toEqual(['18']);

    await inject('POST', `/api/asset-builds/${b.id}/views/all/accept`);
    const saved = await inject('POST', `/api/asset-builds/${b.id}/save`, { add_to_project: true });
    expect(saved.statusCode).toBe(200);
    const asset = AssetDetail.parse(saved.json().asset);
    expect(asset.latest.views.map((v) => v.name)).toEqual([
      'Turnaround',
      'Bust',
      'Face',
      'Full sheet',
    ]);
    expect(asset.notes).toContain('Footwear: Red rubber boots');

    // A shot sends the full sheet as the character's one picture.
    const { shots } = (
      await inject('POST', `/api/projects/${pid}/shots`, {
        request_id: 'rain',
        shots: [{ title: 'Rain', description: 'He looks up.', duration_s: 5 }],
      })
    ).json() as { shots: { id: string; revision: number }[] };
    const shot = shots.at(-1);
    const put = await inject('PUT', `/api/shots/${shot!.id}/materials`, {
      expected_revision: shot!.revision,
      refs: [{ asset_id: asset.id, role: 'picture' }],
    });
    expect(put.json().refs).toEqual([
      expect.objectContaining({
        name: asset.name,
        sheet: true,
        url: asset.latest.views.find((v) => v.name === 'Full sheet')!.url,
      }),
    ]);
  });

  it.each([
    {
      kind: 'scene' as const,
      width: 5472,
      view: 'Reverse angle',
      words: 'The framing must clearly differ',
      models: [H3_IMAGE, H3_IMAGE],
      // Nodes: look prompt, look canvas, view canvas.
      nodes: ['4', '5', '9'],
    },
    {
      kind: 'prop' as const,
      width: 4096,
      view: 'Front',
      words: 'Same object',
      models: [H3_IMAGE, H3_IMAGE],
      nodes: ['4', '5', '9'],
    },
  ])('build a $kind: look from text, then each view from the accepted look', async (t) => {
    const fake = fakeLlm((p) => {
      const last = JSON.stringify(p.messages.at(-1)!.content);
      if (last.includes('tool_result')) return { content: [{ type: 'text', text: 'Pick one.' }] };
      return {
        content: [
          {
            type: 'tool_use',
            id: 'a',
            name: 'make_looks',
            input: { prompt: `A ${t.kind} for the story, rusty and green`, note: 'First idea' },
          },
        ],
      };
    });
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS }, { llm: () => fake.client });
    const defaults = (await inject('GET', '/api/workflow-defaults')).json();
    const fams = (await inject('GET', '/api/workflows'))
      .json()
      .map((f: unknown) => WorkflowFamily.parse(f));
    const look = fams.find(
      (f: WorkflowFamily) => f.purpose === t.kind && !f.name.includes('LoRA'),
    )!;
    // The plain views workflow is the default; the Multiple-Angles LoRA one is there to choose.
    const views = fams.find(
      (f: WorkflowFamily) => f.purpose === `${t.kind}_views` && !f.name.includes('Angles'),
    )!;
    expect(defaults[t.kind]).toBe(look.live.id);
    expect(defaults[`${t.kind}_views`]).toBe(views.live.id);
    await addPod(builtinClasses());

    let b = AssetBuild.parse(
      (
        await inject('POST', '/api/asset-builds', { hold_views: true, kind: t.kind, name: 'Thing' })
      ).json(),
    );
    await inject('POST', `/api/asset-builds/${b.id}/messages`, { text: 'Make it' });
    await settleAll();
    b = AssetBuild.parse((await inject('GET', `/api/asset-builds/${b.id}`)).json());
    expect(b.rounds[0]!.options.every((o) => o.status === 'ready')).toBe(true);
    const lookGraph = pod!.prompts[0]!.graph;
    expect(lookGraph['1']!.inputs.unet_name).toBe(t.models[0]);
    expect(lookGraph[t.nodes[1]!]!.inputs.width).toBe(t.width);
    expect(lookGraph[t.nodes[0]!]!.inputs.string_a).toBe(
      `A ${t.kind} for the story, rusty and green`,
    );

    const sent = pod!.prompts.length;
    // Some views of a place are on hold until the chat model has said what they show.
    const written = () =>
      vi.waitFor(async () => {
        const now = (await inject('GET', `/api/asset-builds/${b.id}`)).json() as AssetBuild;
        expect(now.views.some((v) => v.status === 'held')).toBe(false);
      });
    b = AssetBuild.parse(
      (
        await inject('POST', `/api/asset-builds/${b.id}/look`, {
          job_id: b.rounds[0]!.options[0]!.job_id,
        })
      ).json(),
    );
    expect(b.views).toHaveLength(4);
    expect(b.views[0]!.name).toBe(t.view);
    await written();
    await settleAll();
    b = AssetBuild.parse((await inject('GET', `/api/asset-builds/${b.id}`)).json());
    expect(b.views.map((v) => v.status)).toEqual(['ready', 'ready', 'ready', 'ready']);
    const viewGraphs = pod!.prompts.slice(sent).map((x) => x.graph);
    expect(viewGraphs).toHaveLength(4);
    for (const g of viewGraphs) {
      expect(g['1']!.inputs.unet_name).toBe(t.models[1]);
      expect(g['7']!.inputs.image).toMatch(/\.png$/);
      expect(g['8']!.inputs.string_b).toContain(t.words);
      expect(g[t.nodes[2]!]!.inputs.width).toBe(t.width);
      // The edit model already sees the look: the camera move leads, the look isn't repeated.
      expect(g['8']!.inputs.string_b).toMatch(/^New camera position: /);
      expect(g['8']!.inputs.string_b).not.toContain('rusty and green');
    }
    expect(new Set(viewGraphs.map((g) => g['8']!.inputs.string_b)).size).toBe(4);

    // Remaking one view uses the views workflow too.
    await inject('POST', `/api/asset-builds/${b.id}/views/${encodeURIComponent(t.view)}/retry`, {
      note: 'More moss',
    });
    await written();
    await settleAll();
    const again = pod!.prompts.at(-1)!.graph;
    expect(again['1']!.inputs.unet_name).toBe(t.models[1]);
    expect(again['8']!.inputs.string_b).toContain('More moss');
  });

  it('sends a 1×1 placeholder to a blank picture slot', async () => {
    app = await makeApp();
    await addPod(Object.values(SAMPLE_GRAPH).map((n) => n.class_type));
    const wf = WorkflowDetail.parse(
      (
        await inject('POST', '/api/workflows', {
          name: 'Switching graph',
          purpose: 'character',
          graph: SAMPLE_GRAPH,
        })
      ).json(),
    );
    const put = await inject('PUT', `/api/workflows/${wf.id}/mapping`, {
      ...wf.mapping,
      pictures: [{ node_id: '6', input: 'image', when_empty: 'blank' }],
    });
    expect(put.statusCode).toBe(200);
    const res = await inject('POST', `/api/workflows/${wf.id}/test`, { prompt: 'a test' });
    expect(res.statusCode).toBe(202);
    await settleAll();
    const g = pod!.prompts[0]!.graph;
    expect(g['6']).toBeDefined();
    expect(pod!.uploads).toHaveLength(1);
    expect(pod!.uploads[0]).toContain(String(g['6']!.inputs.image));
    // Sent once per pod.
    await inject('POST', `/api/workflows/${wf.id}/test`, { prompt: 'again' });
    await settleAll();
    expect(pod!.uploads).toHaveLength(1);
  });
  it('runs waiting jobs in groups that need the same models', async () => {
    app = await makeApp();
    const mk = async (name: string, model: string) => {
      const graph = structuredClone(SAMPLE_GRAPH);
      graph['1'].inputs.ckpt_name = model;
      return WorkflowDetail.parse(
        (await inject('POST', '/api/workflows', { name, purpose: 'character', graph })).json(),
      );
    };
    const a = await mk('A', 'a.safetensors');
    const b = await mk('B', 'b.safetensors');
    for (const [w, prompt] of [
      [a, 'a1'],
      [b, 'b1'],
      [a, 'a2'],
    ] as const) {
      await inject('POST', `/api/workflows/${w.id}/test`, { prompt });
      await new Promise((r) => setTimeout(r, 5));
    }
    const groups = (await inject('GET', '/api/queue/groups'))
      .json()
      .map((g: unknown) => QueueGroup.parse(g));
    expect(groups.map((g: QueueGroup) => [g.models, g.queued])).toEqual([
      [['a.safetensors'], 2],
      [['b.safetensors'], 1],
    ]);
    await addPod(Object.values(SAMPLE_GRAPH).map((n) => n.class_type));
    pod!.models = ['a.safetensors', 'b.safetensors'];
    await inject('PATCH', `/api/pods/${(await inject('GET', '/api/pods')).json()[0].id}`, {
      max_concurrent: 1,
    });
    await settleAll();
    expect(pod!.prompts.map((p) => p.graph['2']!.inputs.text)).toEqual(['a1', 'a2', 'b1']);
    // The first job on the pod and the one after the switch load models; a2 reuses a1's.
    const done = (await inject('GET', '/api/jobs')).json().map((j: unknown) => Job.parse(j));
    const switched = Object.fromEntries(done.map((j: Job) => [j.prompt, j.models_switched]));
    expect(switched).toEqual({ a1: true, a2: false, b1: true });
  });

  it('a pod with room finishes one model set before it starts the next', async () => {
    app = await makeApp();
    const mk = async (name: string, model: string) => {
      const graph = structuredClone(SAMPLE_GRAPH);
      graph['1'].inputs.ckpt_name = model;
      return WorkflowDetail.parse(
        (await inject('POST', '/api/workflows', { name, purpose: 'character', graph })).json(),
      );
    };
    const a = await mk('A', 'a.safetensors');
    const b = await mk('B', 'b.safetensors');
    for (const [w, prompt] of [
      [a, 'a1'],
      [b, 'b1'],
      [a, 'a2'],
    ] as const) {
      await inject('POST', `/api/workflows/${w.id}/test`, { prompt });
      await new Promise((r) => setTimeout(r, 5));
    }
    await addPod(Object.values(SAMPLE_GRAPH).map((n) => n.class_type));
    pod!.models = ['a.safetensors', 'b.safetensors'];
    pod!.pollsToFinish = 3;
    // Room for 4, but B waits while A's models are in use.
    await app.dispatcher.tick();
    await app.dispatcher.idle();
    expect(pod!.prompts.map((p) => p.graph['2']!.inputs.text)).toEqual(['a1', 'a2']);
    await settleAll();
    expect(pod!.prompts.map((p) => p.graph['2']!.inputs.text)).toEqual(['a1', 'a2', 'b1']);
  });

  it('pods keep the models they have loaded', () => {
    const x = { id: 'x' };
    const y = { id: 'y' };
    const z = { id: 'z' };
    const loads = new Map<string, PodLoad>([
      ['x', { busy: new Set(), last: 'A' }],
      ['y', { busy: new Set(), last: 'B' }],
      ['z', { busy: new Set(['C']), last: 'C' }],
    ]);
    const wantAll = () => true;
    // A goes to the pod that has A; y keeps B for B's jobs; z is busy with C.
    expect(podsForGroup([x, y, z], loads, 'A', wantAll)).toEqual([x]);
    expect(podsForGroup([x, y, z], loads, 'B', wantAll)).toEqual([y]);
    expect(podsForGroup([x, y, z], loads, 'C', wantAll)).toEqual([z]);
    // No B work left for y: it may switch.
    expect(podsForGroup([x, y, z], loads, 'A', (_p, g) => g !== 'B')).toEqual([x, y]);
    // A new pod with nothing loaded takes anything, after pods already on the models.
    const fresh = { id: 'n' };
    expect(podsForGroup([fresh, x], loads, 'A', wantAll)).toEqual([x, fresh]);
  });

  it('Check warns about ComfyUI settings that unload models, and the studio never frees VRAM', async () => {
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS });
    await addPod(builtinClasses());
    pod!.argv = ['main.py', '--listen', '--disable-smart-memory', '--cache-none'];
    pod!.ramGb = 32;
    const id = (await inject('GET', '/api/pods')).json()[0].id;
    const checked = (await inject('POST', `/api/pods/${id}/check`, {})).json();
    expect(checked.memory).toMatchObject({
      ram_total_gb: 32,
      flags: ['--listen', '--disable-smart-memory', '--cache-none'],
    });
    expect(checked.memory.warnings).toHaveLength(3);
    expect(checked.memory.warnings[0]).toContain('--disable-smart-memory');
    expect(checked.memory.warnings[2]).toContain('64 GB');

    pod!.argv = ['main.py', '--listen'];
    pod!.ramGb = 128;
    const ok = (await inject('POST', `/api/pods/${id}/check`, {})).json();
    expect(ok.memory.warnings).toEqual([]);

    // Run some renders: nothing ever asks ComfyUI to free memory or unload models.
    const fams = (await inject('GET', '/api/workflows')).json();
    for (const f of fams.slice(0, 2))
      await inject('POST', `/api/workflows/${f.live.id}/test`, { prompt: 'x' });
    await settleAll();
    expect(pod!.prompts.length).toBeGreaterThan(0);
    expect(pod!.requests.filter((r) => r === '/free')).toEqual([]);
  });
});

describe('MiniMax H3 Image built-ins', () => {
  const load = (f: string) => JSON.parse(readFileSync(path.join(BUILTINS, f), 'utf8'));
  const files = readdirSync(BUILTINS).filter((f) => f.endsWith('-h3-image.json'));

  it("use the model's own sampling settings and recommended 16 MP sizes", () => {
    const sizes = ['4096x4096', '3552x4736', '5472x3072', '6272x2688'];
    // Storyboard panels are drawn at the 4 MP the model is tuned for, to retake them quickly.
    const panel = files.filter((f) => f.startsWith('storyboard-'));
    expect(files).toHaveLength(10);
    for (const f of files) {
      const nodes = Object.values(asGraph(load(f).graph));
      const canvases = nodes.filter((n) => n.class_type === 'MiniMaxH3ImageConditioning');
      expect(canvases.length, f).toBeGreaterThan(0);
      for (const n of canvases)
        expect(panel.includes(f) ? ['2720x1536'] : sizes, f).toContain(
          `${n.inputs.width}x${n.inputs.height}`,
        );
      for (const n of nodes.filter((x) => x.class_type === 'KSampler'))
        expect(n.inputs, f).toMatchObject({
          steps: 6,
          cfg: 1,
          sampler_name: 'euler',
          scheduler: 'simple',
        });
    }
  });

  it('offer the sci-fi LoRA as a choice, never as the default', async () => {
    app = await makeApp({ BUILTIN_WORKFLOWS_DIR: BUILTINS });
    const fams = (await inject('GET', '/api/workflows'))
      .json()
      .map((f: unknown) => WorkflowFamily.parse(f)) as WorkflowFamily[];
    const defaults = (await inject('GET', '/api/workflow-defaults')).json();
    for (const kind of ['character', 'scene', 'prop'] as const) {
      const plain = load(`${kind}-look-h3-image.json`);
      const sciFi = load(`${kind}-look-with-dc-sci-fi-h3-image.json`);
      expect(defaults[kind]).toBe(fams.find((f) => f.name === plain.name)!.live.id);
      expect(fams.find((f) => f.name === sciFi.name)!.default_for).toEqual([]);
      // The sampler draws with the LoRA, and the prompt it reads opens with the trigger word.
      const g = asGraph(sciFi.graph);
      const from = (id: string, input: string) => g[(g[id]!.inputs[input] as [string, number])[0]]!;
      expect(from('7', 'model').inputs.lora_name).toBe('dc-sci-fi-h3-image.safetensors');
      expect(from('5', 'prompt').inputs).toMatchObject({
        string_a: 'DCSC1F1.',
        string_b: ['4', 0],
      });
      expect(sciFi.mapping).toEqual(plain.mapping);
      expect(sciFi.graph['4']).toEqual(plain.graph['4']);
    }
  });

  it('take over defaults from the Qwen built-ins once, for every project; going back sticks', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'builtins-'));
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
    const open = () => makeApp({ BUILTIN_WORKFLOWS_DIR: dir, DATA_DIR: dataDir });
    const defaults = async (url = '/api/workflow-defaults') => (await inject('GET', url)).json();
    const live = async (name: string) =>
      (await inject('GET', '/api/workflows'))
        .json()
        .map((f: unknown) => WorkflowFamily.parse(f))
        .find((f: WorkflowFamily) => f.name === name)!.live.id;
    const qwen = [
      'character-look-qwen-image-2512.json',
      'scene-look-qwen-image-2512.json',
      'prop-views-with-angles-lora-qwen-image-edit-2511.json',
    ];
    for (const f of qwen) await copyFile(path.join(BUILTINS, f), path.join(dir, f));
    app = await open();
    const oldLook = (await defaults()).character;
    expect(oldLook).toBe(await live('Character look (Qwen-Image 2512)'));
    // One default is the user's own copy: an update must leave that alone.
    const own = (
      await inject('POST', '/api/workflows', {
        name: 'My places',
        purpose: 'scene',
        graph: load(qwen[1]!).graph,
        mapping: load(qwen[1]!).mapping,
      })
    ).json();
    const ownId = own.live?.id ?? own.id;
    await inject('PUT', '/api/workflow-defaults', { purpose: 'scene', workflow_id: ownId });
    expect((await defaults()).scene).toBe(ownId);
    const p = (await inject('POST', '/api/projects', { name: 'P' })).json().project;
    const mine = `/api/projects/${p.id}/workflow-defaults`;
    await inject('PUT', mine, { purpose: 'character', workflow_id: oldLook });
    await app.close();

    for (const f of files) await copyFile(path.join(BUILTINS, f), path.join(dir, f));
    app = await open();
    const h3 = await live('Character look (MiniMax H3 Image)');
    expect((await defaults()).character).toBe(h3);
    expect((await defaults(mine)).project.character).toBe(h3);
    expect((await defaults()).scene).toBe(ownId);
    // Any of the older built-ins for a purpose hands over, the LoRA one too.
    expect((await defaults()).prop_views).toBe(await live('Prop views (MiniMax H3 Image)'));

    await inject('PUT', '/api/workflow-defaults', { purpose: 'character', workflow_id: oldLook });
    await app.close();
    app = await open();
    expect((await defaults()).character).toBe(oldLook);
  });
});

describe('view prompts', () => {
  it('lead with the camera, add the angles LoRA words only when that LoRA is loaded', () => {
    const spec = BUILD_VIEWS.scene[0]!;
    const plain = viewPrompt('scene', 'A mossy bridge', spec, { edit: true, angles: false });
    expect(plain).toMatch(/^New camera position: the camera now stands at the far end/);
    expect(plain).not.toContain('<sks>');
    expect(plain).not.toContain('A mossy bridge');
    const lora = viewPrompt('scene', 'A mossy bridge', spec, { edit: true, angles: true });
    expect(lora).toMatch(/^<sks> back view eye-level shot wide shot\n\nNew camera position/);
    // A text-to-picture workflow can't see the look, so it gets the look first.
    const text = viewPrompt('scene', 'A mossy bridge', spec, { edit: false, angles: false });
    expect(text).toMatch(/^A mossy bridge\n\nCamera: the camera now/);
  });

  it('asks H3 Image for a place without saying "same", and uses written words when there are any', () => {
    const spec = BUILD_VIEWS.scene[0]!;
    const h3 = { edit: true, angles: false, h3: true };
    expect(viewPrompt('scene', 'A mossy bridge', spec, h3)).not.toMatch(/same/i);
    expect(viewPrompt('scene', 'A mossy bridge', spec, { ...h3, h3: false })).toContain(
      'Same place',
    );
    expect(viewPrompt('scene', 'A mossy bridge', spec, h3, 'More moss', 'the stairs')).toBe(
      'New camera position: the stairs. More moss',
    );
  });
});
