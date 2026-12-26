import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { LOOKS } from '../looks';
import { makeRouter } from '../router';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const [first, second] = [LOOKS[0]!, LOOKS[1]!];

async function open() {
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/library')) return Response.json([]);
      if (url === '/api/projects' && init?.method === 'POST')
        posted.push(JSON.parse(init.body as string));
      return Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/projects/new'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const box = await screen.findByLabelText<HTMLTextAreaElement>(
    'How every shot should look and feel',
  );
  const badge = (name: string) => screen.getByRole('button', { name });
  const type = (value: string) => fireEvent.change(box, { target: { value } });
  return { posted, box, badge, type };
}

describe('Ready-made looks on New project', () => {
  it('fills in the look, lets it be edited, and creates the project with the edited words', async () => {
    const { posted, box, badge, type } = await open();
    fireEvent.click(badge(first.name));
    expect(box).toHaveValue(first.text);
    expect(badge(first.name)).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(badge(second.name));
    expect(box).toHaveValue(second.text);
    expect(badge(first.name)).toHaveAttribute('aria-pressed', 'false');

    const edited = `${second.text} Heavy rain.`;
    type(edited);
    expect(badge(second.name)).toHaveAttribute('aria-pressed', 'false');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Countdown' } });
    fireEvent.click(badge('Create project'));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ name: 'Countdown', direction: edited });
  });

  it('takes the text out when the badge is clicked again', async () => {
    const { box, badge } = await open();
    fireEvent.click(badge(first.name));
    fireEvent.click(badge(first.name));
    expect(box).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Put my own text back' })).toBeNull();
  });

  it('keeps words the filmmaker wrote when a badge replaces them', async () => {
    const { box, badge, type } = await open();
    type('My own look');
    fireEvent.click(badge(first.name));
    fireEvent.click(badge(second.name));
    fireEvent.click(badge('Put my own text back'));
    expect(box).toHaveValue('My own look');
    expect(screen.queryByRole('button', { name: 'Put my own text back' })).toBeNull();
  });
});
