import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Shot, ShotStoryboards, Storyboard, StoryboardPanel } from '@studio/shared';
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
const shot = { id: 'shot_1', code: 'S1-C1', revision: 1 } as Shot;

function mount(state: ShotStoryboards, onSend = vi.fn()) {
  const sent: { call: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET')
        sent.push({ call: `${init.method} ${url}`, body: JSON.parse(String(init.body)) });
      return Response.json(state);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <StoryboardCard shot={shot} id="board_1" onSend={onSend} />
      <StoryboardInUse shot={shot} />
    </QueryClientProvider>,
  );
  return { sent, onSend };
}

it('retakes a panel, with new words or not, goes back to an earlier take, and merges', async () => {
  const { sent } = mount(list(board()));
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
  expect(screen.getAllByRole('group')).toHaveLength(1);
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
  mount(list(board({ panels: [panel(1), panel(2), panel(3), making as StoryboardPanel] })));
  expect(await screen.findByText('3 of 4 panels ready')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Merge into one storyboard' })).toBeDisabled();
  const last = screen.getByRole('listitem', { name: 'Panel 4' });
  expect(within(last).getByText('Being drawn')).toBeVisible();
  expect(within(last).getByRole('button', { name: 'Retake panel 4' })).toBeDisabled();
});

it('writes the prompt from the merged one, and keeps it from H3 when switched off', async () => {
  const merged = board({ sheet_url: '/api/files/sheet', sheet_current: true });
  const { sent, onSend } = mount(list(merged, { in_use: 'board_1' }));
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
