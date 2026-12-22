import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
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
