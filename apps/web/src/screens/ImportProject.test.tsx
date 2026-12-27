import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import type { ImportContent, ImportDraft, StartImportBody } from '@studio/shared';
import { makeRouter } from '../router';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sha = (c: string) => c.repeat(64);
const item = (id: string, name: string, kind: ImportContent['items'][number]['kind']) => ({
  ...{ id, name, kind, path: `${name}.png`, sha256: sha(id.at(-1)!) },
  ...{ guess: false, views: [], use_asset_id: null },
});
const draft: ImportDraft = {
  ...{ id: 'imp_1', folder: 'Night', name: 'Night', story: 'Kai runs.', direction: '' },
  ...{ frame_shape: '16:9', texts: [], story_path: null, shot_list: null, updated_at: 't' },
  items: [item('i1', 'Kai', 'character'), item('i2', 'IMG 2', null)],
  shots: [
    {
      ...{ id: 's1', part: 'Alley', title: 'Run', description: '', duration_s: 20, note: '' },
      refs: [
        { name: 'Kai', kind: 'character' },
        { name: 'June', kind: 'character' },
      ],
    },
  ],
  skipped: [{ path: 'script.pdf', reason: 'Save it as .txt, or paste its text into the story.' }],
};

function open(url: string) {
  const calls: [string, unknown][] = [];
  let saved: ImportDraft = draft;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (to: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : init?.body;
      if (init?.method !== 'GET') calls.push([`${init?.method} ${to}`, body]);
      if (to === '/api/imports/files') return Response.json({ sha256: sha('a'), bytes: 1 });
      if (to === '/api/imports') return Response.json(init?.method === 'POST' ? draft : []);
      if (to === '/api/imports/imp_1') {
        if (init?.method === 'PUT') saved = { ...saved, ...(body as ImportContent) };
        return Response.json(saved);
      }
      if (to.startsWith('/api/library')) return Response.json([]);
      if (to === '/api/imports/imp_1/create')
        return Response.json({
          project: {
            ...{ id: 'prj_1', name: 'Rain', story: '', direction: '', frame_shape: '16:9' },
            ...{ revision: 1, created_at: 't', updated_at: 't', counts: { shots: 1, rendered: 0 } },
          },
          ...{ parts: [], shots: [], assets: [] },
        });
      return Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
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
  return calls;
}

it('uploads what it can read from a folder and opens the review page', async () => {
  const calls = open('/projects/import');
  const file = (path: string, text = 'x') =>
    Object.defineProperty(new File([text], path.split('/').pop()!), 'webkitRelativePath', {
      value: path,
    });
  fireEvent.change(await screen.findByLabelText('Folder to import'), {
    target: {
      files: [file('Night/props/Lamp.png'), file('Night/a.pdf'), file('Night/.DS_Store')],
    },
  });
  await screen.findByRole('heading', { name: 'Check the import' });
  expect(calls.map(([c]) => c)).toEqual(['POST /api/imports/files', 'POST /api/imports']);
  expect(calls[1]![1]).toMatchObject({
    folder: 'Night',
    files: [{ path: 'props/Lamp.png' }],
    skipped: [{ path: 'a.pdf' }],
  } satisfies Partial<Record<keyof StartImportBody, unknown>>);
});

it('shows what to check, saves changes before creating, and lists what is still to build', async () => {
  const calls = open('/projects/import?draft=imp_1');
  const checks = within(await screen.findByRole('list', { name: 'To check' }));
  checks.getByText(/1 file will be left out/);
  checks.getByText(/No file for June \(character\)/);
  screen.getByText('It is 20 s long. The studio renders 4 to 15 s.');

  fireEvent.change(screen.getByLabelText('Name of Kai.png'), { target: { value: 'Kai Mercer' } });
  screen.getByRole('button', { name: 'Take Kai Mercer out of shot 1' });
  const create = () => screen.getByRole('button', { name: 'Create project' });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: '' } });
  expect(create()).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Rain' } });
  fireEvent.click(create());

  await screen.findByRole('heading', { name: 'Rain is ready' });
  expect(calls.map(([c]) => c)).toEqual([
    'PUT /api/imports/imp_1',
    'POST /api/imports/imp_1/create',
  ]);
  expect(calls[0]![1]).toMatchObject({
    name: 'Rain',
    items: [{ name: 'Kai Mercer' }, { kind: null }],
    shots: [{ refs: [{ name: 'Kai Mercer' }, { name: 'June' }] }],
  });
  screen.getByText('June');
  expect(screen.getByRole('link', { name: 'Build' })).toHaveAttribute(
    'href',
    '/library/build?kind=character&name=June',
  );
});

it('makes a picture a view of another one, and splits it off again', async () => {
  open('/projects/import?draft=imp_1');
  fireEvent.change(await screen.findByLabelText('Make IMG 2.png an extra view'), {
    target: { value: 'i1' },
  });
  await waitFor(() => expect(screen.queryByLabelText('Name of IMG 2.png')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Make IMG 2.png its own picture' }));
  expect(screen.getByLabelText('Name of IMG 2.png')).toHaveValue('Kai IMG 2');
});
