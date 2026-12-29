import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const version = {
  version: 1,
  sha256: 'a'.repeat(64),
  filename: 'kai.png',
  mime: 'image/png',
  bytes: 10,
  url: '/api/files/x',
  created_at: '2026-12-18T00:00:00Z',
};
const kai = {
  id: 'ast_1',
  kind: 'character',
  name: 'Kai',
  notes: '',
  exact_words: 'Kai, a lanky teen',
  current_version: 1,
  latest: version,
  created_at: version.created_at,
  updated_at: version.created_at,
  projects: [],
  used_by: [
    { project_id: 'prj_1', project_name: 'The Countdown', shot_id: 'shot_1', shot_code: 'S1-C2' },
  ],
};

function serve(routes: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const own = `${init?.method} ${url}`;
      const path = own in routes ? own : url.split('?')[0]!;
      return path in routes
        ? Response.json(routes[path])
        : Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
}

function open(url: string) {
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
}

describe('Library screen', () => {
  it('shows an asset, where it is used, and blocks removing it', async () => {
    serve({
      '/api/health': {
        ok: true,
        service: 'countdown-studio',
        version: '0',
        uptime_s: 1,
        pods: { total: 0, working: 0 },
      },
      '/api/library': [kai],
      '/api/library/character/ast_1': { ...kai, versions: [version] },
    });
    open('/library');
    expect(await screen.findByRole('button', { name: /^Kai.*In 1 shot/ })).toBeInTheDocument();
    expect(await screen.findByText('S1-C2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove from library' })).toBeDisabled();
    expect(screen.getByText(/^Shots in The Countdown still use it/)).toBeInTheDocument();
    expect(screen.getByDisplayValue('Kai, a lanky teen')).toBeInTheDocument();
  });
});

describe('Adding a view', () => {
  it('names it, then opens the builder with what is different', async () => {
    const build = {
      ...{
        id: 'build_1',
        project_id: null,
        kind: 'character',
        name: 'Kai',
        view_name: 'Dry clothes',
      },
      ...{ exact_words: 'Kai, a lanky teen', description: '', edit_asset_id: 'ast_1' },
      ...{ chat: [], rounds: [], look: null, views: [], hold_views: true, views_changed: false },
      ...{ edit_from_current: true, saved_asset_id: null, running: false },
      ...{ created_at: 't', updated_at: 't' },
    };
    serve({
      '/api/library': [kai],
      '/api/library/character/ast_1': { ...kai, versions: [version] },
      '/api/asset-builds': [],
      'POST /api/asset-builds': build,
      '/api/asset-builds/build_1': build,
    });
    open('/library');
    fireEvent.click(await screen.findByRole('button', { name: 'Add a view' }));
    const dialog = screen.getByRole('dialog', { name: 'Add a view to Kai' });
    const go = within(dialog).getByRole('button', { name: 'Open it in the builder' });
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Dry clothes' } });
    expect(go).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('What is different'), {
      target: { value: 'Same clothes, dry' },
    });
    fireEvent.click(go);
    expect(await screen.findByRole('heading', { name: 'Kai, Dry clothes' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Same clothes, dry')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add it to Kai' })).toBeDisabled();
    const sent = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(sent![1]!.body as string)).toMatchObject({
      edit_asset_id: 'ast_1',
      view_name: 'Dry clothes',
    });
  });
});

describe('Removing an asset', () => {
  it('asks first, and names the archived project that loses it', async () => {
    const old = { ...kai, used_by: [{ ...kai.used_by[0], archived: true }] };
    serve({
      '/api/library': [old],
      '/api/library/character/ast_1': { ...old, versions: [version] },
    });
    open('/library');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from library' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove Kai from the library?' });
    expect(within(dialog).getByText(/1 shot in The Countdown \(archived\)/)).toBeInTheDocument();
    const deletes = () =>
      vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'DELETE').length;
    expect(deletes()).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove for good' }));
    await waitFor(() => expect(deletes()).toBe(1));
  });
});

describe('Projects screen', () => {
  it('keeps archived projects apart, and brings one back', async () => {
    const project = (id: string, name: string, archived_at: string | null) => ({
      ...{ id, name, archived_at, story: '', direction: '', frame_shape: '16:9', revision: 1 },
      ...{ created_at: 't', updated_at: 't', counts: { shots: 0, rendered: 0 } },
    });
    const old = project('prj_old', 'Old one', 't');
    const now = project('prj_new', 'New one', null);
    const detail = (p: object) => ({ project: p, parts: [], shots: [], assets: [] });
    serve({
      '/api/projects': [old, now],
      '/api/projects/prj_new': detail(now),
      '/api/projects/prj_old/archived': detail({ ...old, archived_at: null }),
    });
    open('/');
    // The newest one is archived, so the next one is the one to continue.
    expect(await screen.findByRole('heading', { name: 'New one' })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Archived projects (1)'));
    fireEvent.click(screen.getByRole('button', { name: 'Bring back Old one' }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/projects/prj_old/archived',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ archived: false }) }),
      ),
    );
  });

  it('invites a first project when there are none', async () => {
    serve({
      '/api/health': {
        ok: true,
        service: 'countdown-studio',
        version: '0',
        uptime_s: 1,
        pods: { total: 0, working: 0 },
      },
      '/api/projects': [],
    });
    open('/');
    expect(
      await screen.findByRole('heading', { name: 'Start your first project' }),
    ).toBeInTheDocument();
  });

  it('edits and deletes the open project', async () => {
    const project = {
      id: 'prj_1',
      name: 'The Countdown',
      story: 'Kai runs.',
      direction: 'Rain, neon',
      frame_shape: '16:9',
      revision: 3,
      created_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-18T00:00:00Z',
      counts: { shots: 0, rendered: 0 },
    };
    const detail = { project, parts: [], shots: [], assets: [] };
    const calls: { method: string; url: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(init.body as string) : undefined;
        calls.push({ method, url, body });
        if (url === '/api/projects') return Response.json([project]);
        if (url === '/api/projects/prj_1' && method === 'GET') return Response.json(detail);
        if (url === '/api/projects/prj_1' && method === 'PATCH')
          return Response.json({ ...detail, project: { ...project, ...body, revision: 4 } });
        if (url === '/api/projects/prj_1' && method === 'DELETE')
          return new Response(null, { status: 204 });
        return Response.json({ detail: 'Not found' }, { status: 404 });
      }),
    );
    open('/');
    await screen.findByRole('heading', { name: 'The Countdown' });

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    let dialog = screen.getByRole('dialog', { name: 'Edit project' });
    const save = within(dialog).getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Countdown' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: 'PATCH',
        url: '/api/projects/prj_1',
        body: { expected_revision: 3, name: 'Countdown' },
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    dialog = await screen.findByRole('dialog', { name: /^Delete .*\?$/ });
    const del = within(dialog).getByRole('button', { name: 'Delete project' });
    expect(del).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Type The Countdown to confirm'), {
      target: { value: 'The Countdown' },
    });
    fireEvent.click(del);
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
  });
});
