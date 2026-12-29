import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const health = {
  ok: true,
  service: 'countdown-studio',
  version: '0',
  uptime_s: 1,
  pods: { total: 1, working: 0 },
};
const t = '2026-12-18T00:00:00Z';
const pod = {
  id: 'pod_1',
  name: 'Pod 1',
  url: 'https://abc-8188.proxy.runpod.net',
  auth: 'basic',
  username: 'studio',
  password_env: 'POD_1_PASSWORD',
  password_set: false,
  max_concurrent: 1,
  hourly_rate: null,
  state: 'no_password',
  last_error: 'POD_1_PASSWORD is not set in .env',
  last_checked_at: t,
  gpu: null,
  active_jobs: 0,
  checks: null,
  memory: null,
  files_cached: 0,
  down_since: null,
  created_at: t,
};
const mapping = {
  prompt: [{ node_id: '2', input: 'text' }],
  size: [],
  frames: [{ node_id: '4', input: 'length' }],
  fps: 24,
  frame_multiple: 1,
  frame_offset: 0,
  seed: [],
  pictures: [],
  audios: [],
  batch: [],
  output_node_id: '8',
};
const wf = {
  id: 'wf_1',
  family: 'builtin:t2v',
  version: 1,
  name: 'Text to video',
  purpose: 'shot_video',
  kind: 'video',
  source: 'builtin',
  filename: 't2v.json',
  from_family: null,
  live: true,
  tested: true,
  mapping,
  mapping_problems: [],
  node_count: 3,
  created_at: t,
};
const family = {
  family: wf.family,
  name: wf.name,
  purpose: wf.purpose,
  source: 'builtin',
  from_family: null,
  latest: wf,
  live: wf,
  versions: [{ id: 'wf_1', version: 1, live: true, tested: true, created_at: t }],
  default_for: [{ scope: 'global', workflow_id: 'wf_1' }],
};
const defaults = {
  shot_video: 'wf_1',
  shot_action: null,
  character: null,
  character_views: null,
  scene_views: null,
  prop_views: null,
  storyboard: null,
  music: null,
  scene: null,
  prop: null,
};

function serve(routes: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = url.split('?')[0]!;
      return path in routes
        ? Response.json(routes[path])
        : Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
}

function open(url: string) {
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const routes = {
  '/api/health': health,
  '/api/pods': [pod],
  '/api/workflows': [family],
  '/api/workflow-defaults': defaults,
  '/api/workflows/wf_1': {
    ...wf,
    graph: {},
    analysis: {
      nodes: [
        { id: '2', title: 'Positive', class_type: 'CLIPTextEncode', literals: { text: 'x' } },
        { id: '4', title: 'Latent', class_type: 'EmptyLatent', literals: { length: 5 } },
      ],
      class_types: [],
      outputs: [{ node_id: '8', title: 'Save Video' }],
      image_loaders: [],
      audio_loaders: [],
    },
  },
};

describe('Settings screen', () => {
  it('lists pods with a missing password and the workflow defaults', async () => {
    serve(routes);
    open('/settings');
    expect(await screen.findByText('Password not in .env')).toBeInTheDocument();
    expect(screen.getByDisplayValue('POD_1_PASSWORD')).toBeInTheDocument();
    expect(
      await screen.findByRole('combobox', {
        name: 'Default Shot video workflow for every project',
      }),
    ).toHaveDisplayValue('Text to video, built-in');
    // Shot workflows carry the MiniMax H3 licence note; other purposes don't.
    const tip = screen.getByRole('button', { name: 'Licence note for shot video' });
    expect(tip).toHaveAccessibleDescription(/MiniMax H3 license/);
    expect(screen.getAllByRole('button', { name: /Licence note/ })).toHaveLength(2);
  });
});

describe('Pod memory', () => {
  it('lists settings that unload models after a check', async () => {
    serve({
      ...routes,
      '/api/pods': [
        {
          ...pod,
          state: 'ready',
          password_set: true,
          last_error: null,
          gpu: 'NVIDIA GeForce RTX 5090',
          memory: {
            vram_total_gb: 32,
            ram_total_gb: 32,
            flags: ['--disable-smart-memory'],
            warnings: ['ComfyUI is started with --disable-smart-memory.'],
          },
        },
      ],
    });
    open('/settings');
    const list = await screen.findByRole('list', { name: /Settings that unload models/ });
    expect(list).toHaveTextContent('--disable-smart-memory');
    expect(screen.getByText(/RTX 5090 \(32 GB VRAM, 32 GB RAM\)/)).toBeInTheDocument();
  });
});

describe('Workflows screen', () => {
  it('shows a built-in workflow read-only with its connections', async () => {
    serve(routes);
    open('/workflows');
    expect(await screen.findByRole('heading', { name: 'Text to video' })).toBeInTheDocument();
    const prompt = await screen.findByRole('combobox', { name: 'Node for Prompt' });
    expect(prompt).toBeDisabled();
    expect(prompt).toHaveDisplayValue('Positive, text');
    expect(screen.getByText('Everything is connected.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Default for shot video' })).toBeDisabled();
  });

  it('switches storyboards and blockouts on', async () => {
    const llm = {
      ...{ provider: 'anthropic', model: 'claude-opus-5-5', small_model: 'same', debug: false },
      ...{ key_env: 'ANTHROPIC_API_KEY', effort: 'high', max_steps: 12, key_set: true },
    };
    let on = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT')
        on = (JSON.parse(init.body as string) as { experimental: boolean }).experimental;
      return url === '/api/director/model'
        ? Response.json({ ...llm, experimental: on })
        : Response.json(routes[url as keyof typeof routes] ?? {}, {
            status: url in routes ? 200 : 404,
          });
    });
    open('/settings');
    const box = await screen.findByRole('switch', { name: 'Storyboards and blockouts' });
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    await waitFor(() => expect(box).toBeChecked());
    expect(on).toBe(true);
  });

  it('shows what a clean up frees and asks before deleting', async () => {
    const none = { count: 0, bytes: 0 };
    serve({
      ...routes,
      '/api/cleanup': {
        total_bytes: 3e9,
        takes: { count: 4, bytes: 1.2e9 },
        pictures: { count: 1, bytes: 3e8 },
        leftovers: none,
      },
    });
    open('/settings');
    fireEvent.click(await screen.findByRole('checkbox', { name: /Unused build pictures/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Clean up 1.2 GB' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('This deletes 4 takes.');
    const posts = () =>
      vi.mocked(fetch).mock.calls.filter(([u, i]) => u === '/api/cleanup' && i?.method === 'POST');
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1]!.body as string)).toEqual({
      older_than_days: 1,
      piles: ['takes'],
    });
  });
});
