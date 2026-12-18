import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';

afterEach(() => vi.unstubAllGlobals());

const version = {
  version: 1,
  sha256: 'a'.repeat(64),
  filename: 'kai.png',
  mime: 'image/png',
  bytes: 10,
  url: '/api/files/x',
  created_at: '2026-12-18T00:00:00Z',
};
const kai = {
  id: 'ast_1',
  kind: 'character',
  name: 'Kai',
  notes: '',
  exact_words: 'Kai, a lanky teen',
  current_version: 1,
  latest: version,
  created_at: version.created_at,
  updated_at: version.created_at,
  projects: [],
  used_by: [
    { project_id: 'prj_1', project_name: 'The Countdown', shot_id: 'shot_1', shot_code: 'S1-C2' },
  ],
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

describe('Library screen', () => {
  it('shows an asset, where it is used, and blocks removing it', async () => {
    serve({
      '/api/health': {
        ok: true,
        service: 'countdown-studio',
        version: '0',
        uptime_s: 1,
        pods: { total: 0, working: 0 },
      },
      '/api/library': [kai],
      '/api/library/character/ast_1': { ...kai, versions: [version] },
    });
    open('/library');
    expect(await screen.findByRole('button', { name: /^Kai.*In 1 shot/ })).toBeInTheDocument();
    expect(await screen.findByText('S1-C2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
    expect(screen.getByText('Shots still use it, so it can’t be removed.')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Kai, a lanky teen')).toBeInTheDocument();
  });
});

describe('Projects screen', () => {
  it('invites a first project when there are none', async () => {
    serve({
      '/api/health': {
        ok: true,
        service: 'countdown-studio',
        version: '0',
        uptime_s: 1,
        pods: { total: 0, working: 0 },
      },
      '/api/projects': [],
    });
    open('/');
    expect(
      await screen.findByRole('heading', { name: 'Start your first project' }),
    ).toBeInTheDocument();
  });
});
