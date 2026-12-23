import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';
import { lineDiff } from '../linediff';

afterEach(() => vi.unstubAllGlobals());

const director = (over = {}) => ({
  purpose: 'director',
  name: 'Director, whole film',
  when: 'The Whole film chat.',
  variables: [],
  builtin: 'Be brief.\nCall plan_shot first.\nThe end.',
  builtin_calls: 0,
  active_version: 1,
  active_text: 'Be brief.\nThe end.',
  builtin_change: 'unknown',
  project_override: false,
  versions: [
    {
      version: 1,
      scope: 'global',
      text: 'Be brief.\nThe end.',
      created_at: '2026-12-19T12:00:00Z',
      calls: 3,
    },
  ],
  ...over,
});

it('lines up what only one text has', () => {
  expect(lineDiff('a\nb\nd', 'a\nc\nx\nd')).toEqual([
    { mine: 'a', theirs: 'a', same: true },
    { mine: 'b', theirs: 'c', same: false },
    { mine: null, theirs: 'x', same: false },
    { mine: 'd', theirs: 'd', same: true },
  ]);
});

it('compares an older custom prompt with the built-in, and lets you keep it', async () => {
  let info = director();
  const posts: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url instanceof Request ? url.url : url).replace(/^https?:\/\/[^/]+/, '');
    if (init?.method === 'POST' && path.endsWith('/keep')) {
      posts.push(path);
      info = director({ builtin_change: 'none' });
      return Response.json(info);
    }
    if (path.endsWith('/preview')) return Response.json({ pieces: [], unknown: [] });
    if (path.startsWith('/api/prompts')) return Response.json([info]);
    return Response.json({ detail: 'Not found' }, { status: 404 });
  });
  const { routeTree } = makeRouter();
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/prompts'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  expect(await screen.findByLabelText('1 to compare with a newer built-in')).toBeTruthy();
  expect(await screen.findByText(/It may be missing newer rules/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Compare them' }));
  expect(screen.getByRole('cell', { name: 'Call plan_shot first.' })).toBeTruthy();

  // Unsaved edits survive keeping the version.
  const box = screen.getByLabelText('System prompt') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'Be very brief.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Keep v1' }));
  await waitFor(() => expect(screen.queryByText(/It may be missing newer rules/)).toBeNull());
  expect(posts).toEqual(['/api/prompts/director/keep']);
  expect(box.value).toBe('Be very brief.');
});
