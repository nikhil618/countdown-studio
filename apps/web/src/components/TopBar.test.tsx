import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { podsLabel } from './TopBar';
import { makeRouter } from '../router';

afterEach(() => vi.unstubAllGlobals());

describe('podsLabel', () => {
  it('describes the pod pool', () => {
    expect(podsLabel(undefined)).toBe('Checking pods');
    expect(podsLabel({ total: 0, working: 0 })).toBe('No pods yet');
    expect(podsLabel({ total: 3, working: 2 })).toBe('2 of 3 pods working');
  });
});

describe('app shell', () => {
  it('renders the top bar and the screen for the URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ok: true,
          service: 'countdown-studio',
          version: '0.0.0',
          uptime_s: 1,
          pods: { total: 3, working: 2 },
        }),
      ),
    );
    const base = makeRouter();
    const router = createRouter({
      routeTree: base.routeTree,
      history: createMemoryHistory({ initialEntries: ['/workflows'] }),
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('heading', { name: 'Workflows' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(await screen.findByText('2 of 3 pods working')).toBeInTheDocument();
  });
});
