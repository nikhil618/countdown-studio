import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const t = '2026-12-22T00:00:00Z';
const build = (id: string) => ({
  id,
  project_id: null,
  kind: 'scene',
  name: 'Grate From Below',
  exact_words: '',
  description: '',
  edit_asset_id: null,
  chat: [],
  rounds: [],
  look: null,
  views: [],
  hold_views: true,
  views_changed: false,
  edit_from_current: true,
  saved_asset_id: null,
  running: false,
  created_at: t,
  updated_at: t,
});

it('moves on to the latest build when the one in the address was deleted', async () => {
  const asked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = url.split('?')[0]!;
      asked.push(path);
      // The list was read before the delete, so it still names the deleted build.
      if (path === '/api/asset-builds')
        return Response.json([build('build_deleted'), build('build_latest')]);
      if (path === '/api/asset-builds/build_latest') return Response.json(build('build_latest'));
      return Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/library/build?build=build_deleted'] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(router.state.location.search).toEqual({ build: 'build_latest' }));
  await waitFor(() => expect(asked).toContain('/api/asset-builds/build_latest'));
  expect(asked.filter((p) => p === '/api/asset-builds/build_deleted')).toHaveLength(1);
});

it('asks which picture is the cover when a view was corrected after the look', async () => {
  const picture = (job_id: string) => ({
    job_id,
    status: 'ready',
    url: `/api/files/${job_id.repeat(64)}`,
    error: null,
    waiting_for: null,
  });
  const june = {
    ...build('build_june'),
    kind: 'character',
    name: 'June',
    rounds: [{ note: '', prompt: '', description: '', options: [picture('a')] }],
    look: { ...picture('a'), prompt: '' },
    views: [
      { ...picture('b'), name: 'Full sheet', accepted: true, note: 'Add trousers', extra: false },
    ],
    more_views: ['Turnaround'],
  };
  const saved: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/save') || url.endsWith('/views')) saved.push(JSON.parse(`${init!.body}`));
      return url.split('?')[0] === '/api/asset-builds/build_june'
        ? Response.json(june)
        : url.endsWith('/views')
          ? Response.json(june)
          : Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/library/build?build=build_june'] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole('radio', { name: 'Full sheet' })).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Add Turnaround' }));
  await waitFor(() => expect(saved).toEqual([{ name: 'Turnaround' }]));
  fireEvent.click(screen.getByRole('button', { name: 'Save to the library' }));
  await waitFor(() => expect(saved[1]).toEqual({ add_to_project: true, cover: 'Full sheet' }));
  fireEvent.click(screen.getByRole('radio', { name: 'The accepted look' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save to the library' })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save to the library' }));
  await waitFor(() => expect(saved[2]).toEqual({ add_to_project: true }));
});
