import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';
import { useCurrent } from '../state';
import { Filmstrip } from '../components/ui';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const shots = (n: number, perPart: number, rendered = 0) =>
  Array.from({ length: n }, (_, i) => ({
    id: `s${i}`,
    code: `C${i}`,
    title: `Shot ${i}`,
    part: `Part ${Math.floor(i / perPart) + 1}`,
    duration_s: 5,
    status: i < rendered ? 'succeeded' : 'draft',
  }));

it('shows a frame for each shot of a short film', () => {
  render(<Filmstrip shots={shots(40, 10, 1)} />);
  expect(screen.getAllByTitle(/^C\d+, Shot/)).toHaveLength(40);
});

it('shows a block for each part of a long film, filled as far as it is rendered', () => {
  render(<Filmstrip shots={shots(150, 10, 15)} />);
  expect(screen.getAllByTitle(/^Part \d+: 10 shots/)).toHaveLength(15);
  const fill = (title: string) =>
    (screen.getByTitle(title).firstElementChild as HTMLElement).style.width;
  expect(fill('Part 1: 10 shots, 10 rendered')).toBe('100%');
  expect(fill('Part 2: 10 shots, 5 rendered')).toBe('50%');
  expect(fill('Part 3: 10 shots, 0 rendered')).toBe('0%');
});

it('shows one block when there are too many parts too', () => {
  render(<Filmstrip shots={shots(200, 2, 50)} />);
  expect(screen.getByTitle('Whole film: 200 shots, 50 rendered')).toBeTruthy();
});

it('opens the project on screen when you keep directing and none was open', async () => {
  useCurrent.setState({ projectId: undefined });
  const project = {
    ...{ id: 'prj_1', name: 'Grate', story: '', direction: '', frame_shape: '16:9', revision: 1 },
    ...{ created_at: '2026-12-29T00:00:00Z', updated_at: '2026-12-29T00:00:00Z' },
    counts: { shots: 0, rendered: 0 },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const body = url.endsWith('/api/projects')
        ? [project]
        : url.endsWith('/api/projects/prj_1')
          ? { project, parts: [], shots: [], assets: [] }
          : null;
      return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText('Keep directing'));
  await waitFor(() => expect(useCurrent.getState().projectId).toBe('prj_1'));
});
