import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const t = new Date(Date.now() - 90_000).toISOString();
const pod = (id: string, name: string, extra: object = {}) => ({
  id,
  name,
  url: `https://${id}-8188.proxy.runpod.net`,
  auth: 'none',
  username: '',
  password_env: '',
  password_set: false,
  max_concurrent: 1,
  hourly_rate: 2.5,
  state: 'ready',
  last_error: null,
  last_checked_at: t,
  gpu: 'RTX 5090',
  active_jobs: 0,
  checks: [],
  memory: null,
  files_cached: 3,
  down_since: null,
  created_at: t,
  ...extra,
});
const check = (name: string, model: string, in_use: boolean) => ({
  workflow_id: name,
  name,
  missing_nodes: [],
  missing_models: [model],
  in_use,
});
const job = (id: string, extra: object) => ({
  id,
  kind: 'shot_video',
  project_id: 'prj_1',
  shot_id: `sh_${id}`,
  shot_code: `S1-C${id}`,
  workflow_id: 'wf_1',
  workflow_name: 'H3',
  workflow_version: 1,
  pod_id: null,
  pod_name: null,
  status: 'queued',
  seed: 1,
  width: 1280,
  height: 720,
  frames: 120,
  prompt: 'x',
  error: null,
  outputs: [],
  note: '',
  gpu_seconds: null,
  cost: null,
  created_at: t,
  started_at: null,
  render_started_at: null,
  finished_at: null,
  attempts: 0,
  models_switched: false,
  pinned_pod_id: null,
  batch_id: null,
  label: `S1-C${id}`,
  type: 'shot',
  build_id: null,
  waiting_reason: null,
  clip_check: null,
  has_data: true,
  joins: null,
  ...extra,
});

const active = [
  job('1', { status: 'running', pod_id: 'pod_1', pod_name: 'Pod 1', render_started_at: t }),
  job('2', {
    status: 'lost',
    pod_id: 'pod_2',
    pod_name: 'Pod 2',
    render_started_at: t,
    error: 'Pod 2 stopped answering while rendering.',
  }),
  job('3', { status: 'queued' }),
];

describe('Render screen', () => {
  it('shows pods, a lost render with its choices, and the queue', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = url.split('?')[0]!;
        if (init?.method === 'POST') {
          calls.push(`${path} ${String(init.body)}`);
          return Response.json(job('2', { status: 'queued' }));
        }
        if (path === '/api/pods')
          return Response.json([
            pod('pod_1', 'Pod 1', {
              active_jobs: 1,
              checks: [
                check('H3 shot v2', 'h3.safetensors', true),
                check('Old look v3', 'qwen.safetensors', false),
              ],
            }),
            pod('pod_2', 'Pod 2', { state: 'offline', down_since: t }),
          ]);
        if (path === '/api/jobs') return Response.json(url.includes('active=true') ? active : []);
        if (path === '/api/projects') return Response.json([]);
        if (path === '/api/queue/counts')
          return Response.json({ held: 0, waiting: 1, sending: 1, done: 0, failed: 1, lost: 1 });
        if (path === '/api/health')
          return Response.json({
            ok: true,
            service: 'countdown-studio',
            version: '0',
            uptime_s: 1,
            pods: { total: 2, working: 1 },
          });
        return Response.json({ detail: 'Not found' }, { status: 404 });
      }),
    );
    const router = createRouter({
      routeTree: makeRouter().routeTree,
      history: createMemoryHistory({ initialEntries: ['/render'] }),
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('1 rendering, 1 waiting, 1 needs you.')).toBeInTheDocument();
    // The job's name links to its shot in Direct.
    expect(screen.getByRole('link', { name: 'S1-C1' })).toHaveAttribute(
      'href',
      expect.stringContaining('/direct?shot='),
    );
    // Pods are added in Settings, not here; shots are staged from Direct.
    expect(screen.queryByRole('button', { name: 'Stage every shot' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Add a pod' })).toBeNull();
    expect(screen.getByText('Not answering')).toBeInTheDocument();
    expect(screen.getByText(/RTX 5090, 3 references already on it/)).toBeInTheDocument();
    expect(screen.getByText(/stopped answering while rendering/)).toBeInTheDocument();
    // Only a workflow in use gets the warning; the other is named in a closed note.
    expect(screen.getByText('Can’t run H3 shot v2: missing h3.safetensors.')).toBeInTheDocument();
    const note = screen.getByText('1 workflow you don’t use isn’t set up').closest('details')!;
    expect(note).not.toHaveAttribute('open');
    expect(note).toHaveTextContent('Old look v3');
    expect(screen.getByRole('button', { name: 'Take S1-C3 out of the queue' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Render on another pod' }));
    await vi.waitFor(() => expect(calls).toEqual(['/api/jobs/2/move {"pod_id":null}']));
  });

  it('lists every job type in the Queue, says why each waits, and offers to add a pod', async () => {
    const asked: string[] = [];
    const waiting = [
      job('4', {
        kind: 'asset_look',
        shot_id: null,
        shot_code: null,
        label: 'Character look: Mira',
        type: 'character',
        build_id: 'bld_1',
        waiting_reason: 'No pod is added yet. It goes out once you add a pod and it passes Check.',
      }),
      job('5', { label: 'S1-C5, The bridge', waiting_reason: 'Going to a pod in a moment.' }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = url.split('?')[0]!;
        if (path === '/api/jobs') {
          asked.push(url);
          return Response.json(url.includes('group=waiting') ? waiting : []);
        }
        if (path === '/api/pods') return Response.json([]);
        if (path === '/api/projects') return Response.json([]);
        if (path === '/api/queue/counts')
          return Response.json({ held: 0, waiting: 2, sending: 1, done: 7, failed: 0, lost: 0 });
        if (path === '/api/health')
          return Response.json({
            ok: true,
            service: 'countdown-studio',
            version: '0',
            uptime_s: 1,
            pods: { total: 0, working: 0 },
          });
        return Response.json({ detail: 'Not found' }, { status: 404 });
      }),
    );
    const router = createRouter({
      routeTree: makeRouter().routeTree,
      history: createMemoryHistory({ initialEntries: ['/render?view=queue'] }),
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Character look: Mira')).toBeInTheDocument();
    expect(screen.getByText('S1-C5, The bridge')).toBeInTheDocument();
    expect(screen.getByText(/No pod is added yet\. It goes out/)).toBeInTheDocument();
    expect(screen.getByText('No pod is added yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add a pod' })).toHaveAttribute(
      'href',
      '/settings#pods',
    );
    // The Render tab and the Queue tab both count what is rendering and what is waiting.
    expect(await screen.findAllByLabelText('3 rendering or waiting')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /Done\s*7/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Characters' }));
    await vi.waitFor(() =>
      expect(asked.some((u) => u.includes('type=character') && u.includes('group=waiting'))).toBe(
        true,
      ),
    );
  });
  it('puts a waiting shot on hold and checks or releases held ones', async () => {
    const calls: string[] = [];
    const held = [
      job('7', { status: 'held', waiting_reason: 'Waiting for Boss Cave in the Library.' }),
      job('8', {
        status: 'held',
        held_by_hand: true,
        waiting_reason: 'On hold until you release it.',
      }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = url.split('?')[0]!;
        if (init?.method === 'POST') {
          calls.push(path);
          return Response.json(held[0]);
        }
        if (path === '/api/jobs')
          return Response.json(url.includes('group=held') ? held : [job('5', {})]);
        if (path === '/api/pods' || path === '/api/projects') return Response.json([]);
        return Response.json({ detail: 'Not found' }, { status: 404 });
      }),
    );
    const router = createRouter({
      routeTree: makeRouter().routeTree,
      history: createMemoryHistory({ initialEntries: ['/render?view=queue'] }),
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Put S1-C5 on hold' }));
    await vi.waitFor(() => expect(calls).toEqual(['/api/jobs/5/hold']));
    fireEvent.click(screen.getByRole('button', { name: /^On hold/ }));
    expect(await screen.findByText(/Waiting for Boss Cave in the Library/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check S1-C7' }));
    await vi.waitFor(() => expect(calls).toContain('/api/jobs/7/release'));
    expect(screen.getByRole('button', { name: 'Release S1-C8' })).toBeInTheDocument();
  });
  it('opens a job in the Queue to show its prompt, pictures and workflow', async () => {
    const sent = job('6', {
      label: 'S1-C6, Rain through the grate',
      status: 'succeeded',
      prompt: '<Subject 1> Kai looks up as rain falls through the grate.',
      seed: 42,
      pod_name: 'Pod 1',
      started_at: t,
      finished_at: t,
      type: 'shot',
      build_id: null,
      waiting_reason: null,
      clip_check: null,
      has_data: true,
      joins: null,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = url.split('?')[0]!;
        if (path === '/api/jobs') return Response.json(url.includes('group=done') ? [sent] : []);
        if (path === '/api/jobs/6/details')
          return Response.json({
            job: sent,
            comfy_prompt_id: 'cp_1',
            pictures: [
              {
                slot: 1,
                sha256: 'a'.repeat(64),
                filename: 'Kai.png',
                mime: 'image/png',
                url: `/api/files/${'a'.repeat(64)}`,
                pod_filename: 'aaaaaaaaaaaaaaaa.png',
                node_title: 'Reference 1',
              },
            ],
            audios: [],
            music: null,
            only: null,
            placements: [
              {
                what: 'Prompt',
                node_id: '2',
                node_title: 'Positive',
                input: 'text',
                value: sent.prompt,
                empty: null,
              },
              {
                what: 'Picture 2',
                node_id: '7',
                node_title: 'Reference 2',
                input: 'image',
                value: null,
                empty: 'removed',
              },
            ],
            graph: { '2': { class_type: 'CLIPTextEncode', inputs: { text: sent.prompt } } },
            graph_source: 'sent',
            takes: [{ end: 'start', pod_filename: 'studio/ab12.safetensors' }],
          });
        if (path === '/api/pods') return Response.json([pod('p1', 'Pod 1')]);
        if (path === '/api/projects') return Response.json([]);
        if (path === '/api/queue/counts')
          return Response.json({ held: 0, waiting: 0, sending: 0, done: 1, failed: 0, lost: 0 });
        if (path === '/api/health')
          return Response.json({
            ok: true,
            service: 'countdown-studio',
            version: '0',
            uptime_s: 1,
            pods: { total: 1, working: 1 },
          });
        return Response.json({ detail: 'Not found' }, { status: 404 });
      }),
    );
    const router = createRouter({
      routeTree: makeRouter().routeTree,
      history: createMemoryHistory({ initialEntries: ['/render?view=queue&group=done'] }),
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole('button', { name: 'See what S1-C6, Rain through the grate sends' }),
    );
    const panel = await screen.findByRole('region', {
      name: 'Details of S1-C6, Rain through the grate',
    });
    expect(panel).toHaveTextContent('Kai looks up as rain falls through the grate.');
    expect(panel).toHaveTextContent('Prompt (57 characters)');
    expect(panel).toHaveTextContent('cp_1');
    expect(screen.getByAltText('Picture 1, Kai.png')).toBeInTheDocument();
    expect(panel).toHaveTextContent('= <Subject 1>');
    expect(panel).toHaveTextContent('Into Reference 1');
    expect(panel).toHaveTextContent('The prompt above');
    expect(panel).toHaveTextContent('Nothing to put here, so this node was taken out');
    expect(panel).toHaveTextContent('ComfyUI workflow sent to the pod');

    fireEvent.click(screen.getByRole('button', { name: /Hide what S1-C6/ }));
    expect(screen.queryByRole('region', { name: /Details of/ })).not.toBeInTheDocument();
  });
});
