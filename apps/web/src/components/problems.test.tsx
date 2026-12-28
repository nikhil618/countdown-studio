import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { api } from '../api';
import { useUpdate } from '../update';
import { ProblemsButton, Toasts, UpdateBanner, toastProblem, useToasts } from './problems';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useToasts.setState({ toasts: [] });
  useUpdate.setState({ build: undefined, updated: false });
});

const problem = {
  id: 'prob_1',
  at: '2026-12-18T19:00:00.000Z',
  kind: 'job_timeout',
  message: 'Rendered for more than 60 minutes on Pod 1, so it was stopped.',
  job_id: 'job_1',
  pod_id: 'pod_1',
  project_id: 'prj_1',
  shot_id: 'shot_1',
  shot_code: 'S1-C2',
  seen: false,
};

function mount(Ui: () => React.ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: Ui }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('problems', () => {
  it('shows how many are new, lists them and marks them seen', async () => {
    const calls: string[] = [];
    let seen = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.startsWith('/api/problems/seen')) {
          seen = true;
          return Response.json({ marked: 1 });
        }
        return Response.json({ items: [{ ...problem, seen }], unseen: seen ? 0 : 1 });
      }),
    );
    mount(ProblemsButton);
    const bell = await screen.findByRole('button', { name: 'Problems, 1 new' });
    fireEvent.click(bell);
    const panel = screen.getByRole('dialog', { name: 'Problems' });
    expect(within(panel).getByText('Render ran too long, S1-C2')).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'Open Render' })).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Mark all as seen' }));
    await waitFor(() => expect(calls).toContain('POST /api/problems/seen'));
    expect(await screen.findByRole('button', { name: 'Problems' })).toBeInTheDocument();
  });

  it('deletes one problem, and clears all after a confirm', async () => {
    const calls: string[] = [];
    let items = [problem, { ...problem, id: 'prob_2', kind: 'pod_down', shot_code: null }];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (method === 'DELETE') {
          items = items.filter((p) => !url.endsWith(p.id));
          return new Response(null, { status: 204 });
        }
        if (url === '/api/problems/delete') {
          const n = items.length;
          items = [];
          return Response.json({ deleted: n });
        }
        return Response.json({ items, unseen: items.length });
      }),
    );
    mount(ProblemsButton);
    fireEvent.click(await screen.findByRole('button', { name: 'Problems, 2 new' }));
    const panel = screen.getByRole('dialog', { name: 'Problems' });
    fireEvent.click(
      within(panel).getByRole('button', { name: 'Delete Render ran too long, S1-C2' }),
    );
    await waitFor(() => expect(calls).toContain('DELETE /api/problems/prob_1'));
    await waitFor(() =>
      expect(within(panel).queryByText('Render ran too long, S1-C2')).not.toBeInTheDocument(),
    );

    fireEvent.click(within(panel).getByRole('button', { name: 'Clear all' }));
    expect(calls).not.toContain('POST /api/problems/delete');
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete all' }));
    await waitFor(() => expect(calls).toContain('POST /api/problems/delete'));
    expect(await within(panel).findByText(/Nothing has gone wrong/)).toBeInTheDocument();
  });

  it('pops up an alert for a new problem', async () => {
    mount(Toasts);
    act(() => toastProblem(problem));
    expect(await screen.findByText('Render ran too long, S1-C2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(screen.queryByText('Render ran too long, S1-C2')).not.toBeInTheDocument(),
    );
  });
});

describe('an update while the page is open', () => {
  /** A studio at `build`, whose prompts this page can't read. */
  function studio() {
    const at = { build: 'a', reports: 0 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/issues/page') at.reports++;
        if (url === '/api/health')
          return Response.json({
            ...{ ok: true, service: 'countdown-studio', version: '0', build: at.build },
            ...{ uptime_s: 1, pods: { total: 0, working: 0 } },
          });
        return Response.json([{ purpose: 'from_the_future' }]);
      }),
    );
    return at;
  }

  it('asks for a reload, and does not call the answer it can’t read a bug', async () => {
    const at = studio();
    mount(UpdateBanner);
    await api.health();
    await api.health();
    expect(useUpdate.getState().updated).toBe(false);
    at.build = 'b';
    await act(() => expect(api.prompts()).rejects.toThrow());
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(at.reports).toBe(0);
  });

  it('still reports an answer it can’t read when nothing was updated', async () => {
    const at = studio();
    await api.health();
    await expect(api.prompts()).rejects.toThrow();
    await waitFor(() => expect(at.reports).toBe(1));
    expect(useUpdate.getState().updated).toBe(false);
  });
});
