import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import type { Shot, ShotStoryboards, Storyboard, StoryboardPanel } from '@studio/shared';
import { makeRouter } from '../router';
import { useCurrent } from '../state';
import { StoryboardCard, StoryboardInUse } from './Storyboard';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const take = (id: string, status = 'ready') => ({
  ...{ job_id: id, status, url: status === 'ready' ? `/api/files/${id}` : null },
  ...{ label: '', error: null, waiting_for: null },
});
const panel = (n: number, ids: string[] = [`j${n}`]): StoryboardPanel =>
  ({
    ...{ moment: `${n} s`, caption: `Beat ${n}`, view: `Words of panel ${n}.` },
    takes: ids.map((id) => take(id)),
    picked: ids.at(-1) ?? null,
  }) as unknown as StoryboardPanel;
const board = (more: Partial<Storyboard> = {}): Storyboard => ({
  ...{ id: 'board_1', shot_id: 'shot_1', number: 1, request: '' },
  panels: [panel(1), panel(2, ['j2', 'j2b']), panel(3), panel(4)],
  ...{ sheet_url: null, sheet_current: false, shot_changed: false },
  created_at: '2026-12-27T00:00:00Z',
  ...more,
});
const list = (b: Storyboard, more: Partial<ShotStoryboards> = {}): ShotStoryboards => ({
  ...{ versions: [b], in_use: null, send: true, send_problem: null },
  ...more,
});
const t = '2026-12-27T00:00:00Z';
const shot: Shot = {
  ...{ id: 'shot_1', project_id: 'prj_1', code: 'S1-C1', position: 0, part: 'Opening' },
  ...{ title: 'The stalk', description: 'Kai runs home.', duration_s: 10, status: 'draft' },
  ...{ prompt_sections: null, refs: [], staging: null, cut_job_id: null, join: null },
  ...{ hold_look: false, revision: 1, created_at: t, updated_at: t },
} as Shot;

const asset = (id: string, kind: string, name: string) => ({
  ...{ id, kind, name, notes: '', exact_words: '', tags: [], current_version: 1 },
  latest: {
    ...{ version: 1, sha256: 'a'.repeat(64), filename: 'x.png', mime: 'image/png', bytes: 1 },
    ...{ url: `/api/files/${id}`, created_at: t, views: [] },
  },
  ...{ created_at: t, updated_at: t, projects: [], used_by: [] },
});
const kai = asset('ast_k', 'character', 'Kai');
const item = asset('ast_b', 'storyboard', 'The stalk, storyboard 1');

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function serve(state: ShotStoryboards) {
  const sent: { call: string; body: unknown }[] = [];
  const b = state.versions[0]!;
  const card = {
    ...{ shot_id: 'shot_1', shot_code: 'S1-C1', shot_title: 'The stalk', project_id: 'prj_1' },
    ...{ project_name: 'The Countdown', storyboard: b, in_use: !!state.in_use },
    asset_id: b.sheet_url ? 'ast_b' : null,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') {
        sent.push({ call: `${init.method} ${url}`, body: JSON.parse(String(init.body)) });
        return Response.json(state);
      }
      if (url.endsWith('/shots/shot_1')) return Response.json(shot);
      if (url.endsWith('/shots/shot_1/storyboards')) return Response.json(state);
      if (url.endsWith('/api/storyboards')) return Response.json([card]);
      if (url.endsWith('/library/storyboard/ast_b'))
        return Response.json({ ...item, versions: [item.latest] });
      if (url.endsWith('/api/library')) return Response.json(b.sheet_url ? [kai, item] : [kai]);
      if (url.includes('/api/library')) return Response.json({ ...kai, versions: [kai.latest] });
      return Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  return sent;
}

/** The studio, opened at an address. */
function open(state: ShotStoryboards, at = '/library/storyboards/shot_1') {
  const sent = serve(state);
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { sent, router };
}

/** The storyboard as the shot's chat and page show it. */
function onDirect(state: ShotStoryboards) {
  const sent = serve(state);
  const onSend = vi.fn();
  const root = createRootRoute({
    component: () => (
      <>
        <StoryboardCard shot={shot} id="board_1" onSend={onSend} />
        <StoryboardInUse shot={shot} />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { sent, onSend };
}

it('retakes a panel, with new words or not, goes back to an earlier take, and merges', async () => {
  const { sent } = open(list(board()));
  const at = '/api/storyboards/board_1';
  fireEvent.click(await screen.findByRole('button', { name: 'Retake panel 1' }));
  await waitFor(() =>
    expect(sent.at(-1)).toEqual({ call: `POST ${at}/panels/1/retake`, body: {} }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Edit panel 3' }));
  const words = screen.getByLabelText('What panel 3 shows');
  expect(words).toHaveValue('Words of panel 3.');
  fireEvent.change(words, { target: { value: 'Closer on the bag.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Retake panel 3 with my words' }));
  await waitFor(() =>
    expect(sent.at(-1)).toEqual({
      call: `POST ${at}/panels/3/retake`,
      body: { view: 'Closer on the bag.' },
    }),
  );
  // Only panel 2 has more than one take to choose from.
  expect(screen.getAllByRole('group', { name: /^Takes of panel/ })).toHaveLength(1);
  fireEvent.click(await screen.findByRole('button', { name: 'Use take 1 of panel 2' }));
  await waitFor(() =>
    expect(sent.at(-1)).toEqual({ call: `PUT ${at}/panels/2/pick`, body: { job_id: 'j2' } }),
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Merge into one storyboard' })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Merge into one storyboard' }));
  await waitFor(() => expect(sent.at(-1)!.call).toBe(`POST ${at}/merge`));
});

it('waits for every panel before it can merge', async () => {
  const making = { ...panel(4), takes: [take('j4', 'making')], picked: null };
  open(list(board({ panels: [panel(1), panel(2), panel(3), making as StoryboardPanel] })));
  expect(await screen.findByText('Storyboard 1. 3 of 4 panels ready.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Merge into one storyboard' })).toBeDisabled();
  const last = screen.getByRole('listitem', { name: 'Panel 4' });
  expect(within(last).getByText('Being drawn')).toBeVisible();
  expect(within(last).getByRole('button', { name: 'Retake panel 4' })).toBeDisabled();
});

it('writes the prompt from the merged one, and keeps it from H3 when switched off', async () => {
  const merged = board({ sheet_url: '/api/files/sheet', sheet_current: true });
  const { sent, onSend } = onDirect(list(merged, { in_use: 'board_1' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Write the prompt from it' }));
  expect(onSend).toHaveBeenCalledWith('Write the prompt for S1-C1 from storyboard 1.');
  const page = screen.getByRole('region', { name: 'Storyboard in use' });
  fireEvent.click(within(page).getByRole('checkbox', { name: /Send it to H3/ }));
  await waitFor(() =>
    expect(sent.at(-1)).toEqual({
      call: 'PUT /api/shots/shot_1/storyboard',
      body: { storyboard_id: 'board_1', send: false },
    }),
  );
  await waitFor(() => expect(within(page).getByRole('button')).toBeEnabled());
  fireEvent.click(within(page).getByRole('button', { name: 'Stop using it' }));
  await waitFor(() => expect(sent.at(-1)!.body).toEqual({ storyboard_id: null }));
});

it('shows how far it is in the chat, and leaves the panels to the Library', async () => {
  onDirect(list(board()));
  const card = await screen.findByRole('region', { name: 'Storyboard 1' });
  expect(within(card).getByText('Ready to merge')).toBeVisible();
  expect(within(card).queryByRole('button')).toBeNull();
  expect(within(card).getByRole('link', { name: 'Open in the Library' })).toHaveAttribute(
    'href',
    '/library/storyboards/shot_1?version=1',
  );
});

it('waits beside the other library items until it is merged, and leads back to its shot', async () => {
  const { router } = open(list(board()), '/library');
  // Under All, with Kai.
  const card = await screen.findByRole('link', { name: /The stalk, storyboard 1.*ready to merge/ });
  expect(await screen.findByRole('button', { name: /^Kai/ })).toBeVisible();
  expect(screen.getByRole('button', { name: 'All 2' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Storyboards 1' })).toBeVisible();
  fireEvent.click(card);
  expect(await screen.findByRole('heading', { name: 'S1-C1, The stalk' })).toBeVisible();
  // The way back opens the shot's own project.
  useCurrent.setState({ projectId: 'prj_other' });
  fireEvent.click(screen.getByRole('link', { name: 'Back to S1-C1' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/direct'));
  expect(useCurrent.getState().projectId).toBe('prj_1');
});

it('opens a merged one in the same side panel as a character, with a way to its panels', async () => {
  const merged = board({ sheet_url: '/api/files/sheet', sheet_current: true });
  open(list(merged, { in_use: 'board_1' }), '/library');
  fireEvent.click(await screen.findByRole('button', { name: 'Storyboards 1' }));
  fireEvent.click(await screen.findByRole('button', { name: /^The stalk, storyboard 1/ }));
  const side = await screen.findByRole('complementary', { name: 'Selected reference' });
  expect(await within(side).findByRole('link', { name: 'Open its panels' })).toHaveAttribute(
    'href',
    '/library/storyboards/shot_1?version=1',
  );
  expect(within(side).getByText(/in The Countdown. Merged, in use/)).toBeVisible();
  // It follows its panels and its shot, so it has no file to replace and no words of its own.
  expect(within(side).queryByText('Replace file')).toBeNull();
  expect(within(side).queryByText(/Exact words/)).toBeNull();
  expect(within(side).getByRole('button', { name: 'Remove' })).toBeVisible();
});
