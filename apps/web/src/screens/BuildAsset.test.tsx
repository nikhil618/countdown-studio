import { StrictMode } from 'react';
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

const picture = (job_id: string) => ({
  job_id,
  status: 'ready',
  url: `/api/files/${job_id.repeat(64)}`,
  error: null,
  waiting_for: null,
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

it('says which trigger word the workflow adds by itself', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.split('?')[0] === '/api/asset-builds/build_arena'
        ? Response.json({ ...build('build_arena'), trigger_word: 'DCSC1F1' })
        : Response.json({ detail: 'Not found' }, { status: 404 }),
    ),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/library/build?build=build_arena'] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText('DCSC1F1')).toBeInTheDocument();
});

it('asks which picture is the cover when a view was corrected after the look', async () => {
  const june = {
    ...build('build_june'),
    kind: 'character',
    name: 'June',
    exact_words: 'June, a nurse',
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
      if (url.endsWith('/check-words'))
        return Response.json({ differences: [], suggestion: 'June, a nurse' });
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

it('adds a library picture as a reference, and says what to use from it', async () => {
  const sha = 'c'.repeat(64);
  const version = {
    version: 1,
    sha256: 'a'.repeat(64),
    filename: 'kai.png',
    mime: 'image/png',
    bytes: 1,
    url: `/api/files/${'a'.repeat(64)}`,
    created_at: t,
    cover: '',
    exact_words: '',
    views: [{ name: 'Face', sha256: sha, url: `/api/files/${sha}` }],
  };
  const kai = {
    id: 'asset_kai',
    kind: 'character',
    name: 'Kai',
    notes: '',
    exact_words: '',
    current_version: 1,
    latest: version,
    created_at: t,
    updated_at: t,
    projects: [],
    used_by: [],
  };
  let now = { ...build('build_young'), kind: 'character', name: 'Young Kai', refs: [] as object[] };
  const patches: { refs: object[] }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0];
      if (path === '/api/asset-builds/build_young') {
        if (init?.method === 'PATCH') {
          const body = JSON.parse(`${init.body}`) as { refs: { sha256: string }[] };
          patches.push(body);
          now = { ...now, refs: body.refs.map((r) => ({ ...r, url: `/api/files/${r.sha256}` })) };
        }
        return Response.json(now);
      }
      if (path === '/api/library') return Response.json([kai]);
      return Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/library/build?build=build_young'] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'From the library' }));
  fireEvent.click(await screen.findByRole('radio', { name: /Kai/ }));
  fireEvent.click(screen.getByRole('radio', { name: 'Face' }));
  fireEvent.click(screen.getByRole('button', { name: 'Use Kai' }));
  const keep = await screen.findByRole('textbox', { name: 'What to use from Kai' });
  const ref = { sha256: sha, name: 'Kai', asset_id: 'asset_kai', picture: 'Face' };
  expect(patches[0]).toEqual({ refs: [{ ...ref, keep: '' }] });
  fireEvent.blur(keep, { target: { value: 'the same person, aged 8' } });
  await waitFor(() =>
    expect(patches[1]).toEqual({ refs: [{ ...ref, keep: 'the same person, aged 8' }] }),
  );
});

it('saves an accepted look with views left out, and says which', async () => {
  const kai = {
    ...build('build_kai'),
    kind: 'character',
    name: 'Kai',
    rounds: [{ note: '', prompt: '', description: '', options: [picture('a')] }],
    look: { ...picture('a'), prompt: '' },
    views: [{ ...picture('b'), name: 'Bust', accepted: false, note: '', extra: false }],
    more_views: ['Full sheet'],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.split('?')[0] === '/api/asset-builds/build_kai'
        ? Response.json(kai)
        : Response.json({ detail: 'Not found' }, { status: 404 }),
    ),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/library/build?build=build_kai'] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole('button', { name: 'Save to the library' })).toBeEnabled();
  expect(screen.getByText('Not accepted, so left out: Bust.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add Full sheet' })).toBeInTheDocument();
});

/** A build with an accepted look, a studio that answers the words check, and what was sent. */
async function wordsBuild(words: string, answer: object | null) {
  let now = {
    ...build('build_shop'),
    name: 'Shop Rooftop',
    exact_words: words,
    rounds: [{ note: '', prompt: 'A night rooftop', description: '', options: [picture('a')] }],
    look: { ...picture('a'), prompt: 'A night rooftop' },
    more_views: [],
  };
  const sent: { what: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]!;
      const body = init?.body ? JSON.parse(`${init.body}`) : {};
      if (path.endsWith('/check-words')) {
        sent.push({ what: 'check', body });
        return answer
          ? Response.json(answer)
          : Response.json(
              { detail: { code: 'LLM_FAILED', message: 'The model is down.' } },
              { status: 502 },
            );
      }
      if (path === '/api/asset-builds/build_shop/save') {
        sent.push({ what: 'save', body });
        return Response.json({ detail: 'Enough for the test' }, { status: 409 });
      }
      if (path !== '/api/asset-builds/build_shop')
        return Response.json({ detail: 'Not found' }, { status: 404 });
      if (init?.method === 'PATCH') {
        sent.push({ what: 'patch', body });
        now = { ...now, ...body };
      }
      return Response.json(now);
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/library/build?build=build_shop'] }),
  });
  render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  const box = await screen.findByLabelText('Exact words used in every prompt');
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  return { sent, box, press, of: (what: string) => sent.filter((s) => s.what === what) };
}

it('fills in empty words from the accepted picture, and keeps them', async () => {
  const w = await wordsBuild('', { differences: [], suggestion: 'Shop Rooftop, wet gravel' });
  await waitFor(() => expect(w.box).toHaveValue('Shop Rooftop, wet gravel'));
  expect(w.of('check')).toMatchObject([{ body: { words: '', about: 'A night rooftop' } }]);
  expect(w.of('patch')).toMatchObject([{ body: { exact_words: 'Shop Rooftop, wet gravel' } }]);
  w.press('Save to the library');
  await waitFor(() => expect(w.of('save')).toHaveLength(1));
  expect(w.of('check')).toHaveLength(1);
});

it('checks the words on save, and saves at once when they match', async () => {
  const w = await wordsBuild('Dry gravel', { differences: [], suggestion: 'Dry gravel' });
  expect(w.sent).toEqual([]);
  w.press('Save to the library');
  await waitFor(() => expect(w.sent.map((s) => s.what)).toEqual(['check', 'save']));
});

const wet = {
  differences: [{ picture: 'wet gravel', words: 'dry gravel' }],
  suggestion: 'Wet gravel',
};

it('asks before it saves when the words and the picture differ', async () => {
  const w = await wordsBuild('Dry gravel', wet);
  w.press('Save to the library');
  await screen.findByRole('button', { name: 'Use these words and save' });
  expect(w.of('save')).toEqual([]);
  expect(w.box).toHaveValue('Dry gravel');
  w.press('Use these words and save');
  await waitFor(() => expect(w.of('save')).toHaveLength(1));
  expect(w.of('patch')).toMatchObject([{ body: { exact_words: 'Wet gravel' } }]);
});

it('saves the person’s own words when they say so, and asks again only after a change', async () => {
  const w = await wordsBuild('Dry gravel', wet);
  w.press('Save to the library');
  fireEvent.click(await screen.findByRole('button', { name: 'Save with mine' }));
  await waitFor(() => expect(w.of('save')).toHaveLength(1));
  expect(w.of('patch')).toEqual([]);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save to the library' })).toBeEnabled(),
  );
  w.press('Save to the library');
  await waitFor(() => expect(w.of('save')).toHaveLength(2));
  expect(w.of('check')).toHaveLength(1);
  fireEvent.change(w.box, { target: { value: 'Grey gravel' } });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save to the library' })).toBeEnabled(),
  );
  w.press('Save to the library');
  await waitFor(() => expect(w.of('check')).toHaveLength(2));
});

it('still saves when the check can’t run', async () => {
  const w = await wordsBuild('Dry gravel', null);
  w.press('Save to the library');
  fireEvent.click(await screen.findByRole('button', { name: 'Save without checking' }));
  await waitFor(() => expect(w.of('save')).toHaveLength(1));
});
