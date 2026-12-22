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
const shot = {
  id: 'shot_1',
  project_id: 'prj_1',
  code: 'S1-C1',
  position: 0,
  part: 'Opening',
  title: 'The stalk',
  description: 'Kai runs home.',
  duration_s: 6,
  status: 'draft',
  prompt_sections: { refmap: 'Create a 6-second 16:9 video.', action: 'Old words <Subject 4>.' },
  refs: [],
  staging: null,
  cut_job_id: null,
  revision: 3,
  created_at: t,
  updated_at: t,
};
const project = {
  project: {
    id: 'prj_1',
    name: 'The Countdown',
    story: '',
    direction: '',
    frame_shape: '16:9',
    revision: 1,
    created_at: t,
    updated_at: t,
    counts: { shots: 1, rendered: 0 },
  },
  parts: [],
  shots: [shot],
  assets: [],
};

/** Opens the screen with renders refused for the given reasons. */
function mount(codes: string[]) {
  const sent: { call: string; body: string }[] = [];
  const problems = codes.map((code) => ({ code, message: `Refused: ${code}` }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]!;
      const method = init?.method ?? 'GET';
      if (method !== 'GET') sent.push({ call: `${method} ${path}`, body: String(init?.body) });
      if (path === '/api/shots/shot_1/submit')
        return Response.json({ detail: { ...problems[0], problems } }, { status: 400 });
      const routes: Record<string, unknown> = {
        '/api/shots/shot_1': shot,
        '/api/projects/prj_1': project,
        '/api/shots/shot_1/takes': [],
        '/api/shots/shot_1/preflight': {
          shot_id: 'shot_1',
          code: 'S1-C1',
          ok: false,
          problems,
          warnings: [],
        },
        '/api/shots/shot_1/write-prompt': {
          prompt_sections: { refmap: 'Create a 6-second 16:9 video.', action: 'Fresh words.' },
          chars: 40,
          rewritten: false,
          problems: [],
          warnings: [],
        },
      };
      return path in routes
        ? Response.json(routes[path])
        : Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/direct/shot_1/takes'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return sent;
}

it('writes a new prompt to look over when the saved one no longer fits', async () => {
  const sent = mount(['UNKNOWN_SUBJECT']);
  fireEvent.click(await screen.findByRole('button', { name: 'Render take 1' }));
  expect(await screen.findByDisplayValue('Fresh words.')).toBeInTheDocument();
  expect(screen.getByText(/no longer fits this shot, so here is a new one/)).toBeInTheDocument();
  // Nothing is saved or rendered by itself.
  expect(sent.map((s) => s.call)).toEqual([
    'POST /api/shots/shot_1/submit',
    'POST /api/shots/shot_1/write-prompt',
  ]);

  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  expect(await screen.findByText('Old words <Subject 4>.')).toBeInTheDocument();
  expect(screen.queryByText(/no longer fits this shot/)).toBeNull();
});

it('does not write one when something else is also in the way', async () => {
  const sent = mount(['UNKNOWN_SUBJECT', 'BAD_DURATION']);
  fireEvent.click(await screen.findByRole('button', { name: 'Render take 1' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  await waitFor(() => expect(screen.getAllByText(/Refused: UNKNOWN_SUBJECT/)).toHaveLength(2));
  expect(sent).toHaveLength(1);
});
