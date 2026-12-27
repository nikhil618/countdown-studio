import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Blockout, BlockoutPlay, Shot, ShotBlockouts } from '@studio/shared';
import { BlockoutPanel } from './BlockoutPanel';

/** jsdom draws no 3D, so the player only notes what it is told. */
const player = vi.hoisted(() => ({ looks: [] as string[], times: [] as number[], closed: 0 }));
vi.mock('@studio/blockout/controls', () => ({
  Player: class {
    setLook = (l: string) => void player.looks.push(l);
    seek = (t: number) => void player.times.push(t);
    dispose = () => void player.closed++;
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const aim = { at: 'point', x: 0, y: 1, z: 0 };
const PLAY: BlockoutPlay = {
  scene: {
    ...{ summary: '', ground: true, set: [], people: [], things: [] },
    camera: { style: 'smooth', x: 0, y: 2, z: 5, aim, lens: 35, moves: [] },
  },
  ...{ duration_s: 4, w: 896, h: 512 },
};

const version = (n: number, more: Partial<Blockout> = {}): Blockout => ({
  ...{ id: `blk_${n}`, shot_id: 'shot_1', number: n, request: 'Crane down.', from_number: null },
  ...{ status: 'ready', progress: 1, error: null, summary: 'Kai stops at the drain.' },
  camera: ['0-4 s: Pedestal Down, keeping Kai in frame'],
  cast: [{ name: 'Kai', color: 'red', hex: '#d63a34' }],
  ...{ notes: [], tips: [], duration_s: 4, frames: 107, created_at: '2026-12-24T00:00:00Z' },
  ...{ video_url: `/api/files/c${n}`, depth_url: `/api/files/d${n}` },
  ...more,
});

function mount(state: ShotBlockouts) {
  const sent: { call: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') {
        const body = init.body ? (JSON.parse(init.body as string) as unknown) : undefined;
        sent.push({ call: `${init.method} ${url}`, body });
      }
      if (String(url).endsWith('/scene')) return Response.json(PLAY);
      return Response.json(state);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BlockoutPanel shot={{ id: 'shot_1', duration_s: 4 } as Shot} />
    </QueryClientProvider>,
  );
  return sent;
}

it('sends a description, with camera moves added by a tap', async () => {
  const sent = mount({ versions: [], guide_id: null, guide_problem: null });
  fireEvent.change(screen.getByLabelText('The scene and the camera'), {
    target: { value: 'Kai stands on the grate.' },
  });
  fireEvent.click(screen.getByRole('button', { name: '+ Crane down' }));
  fireEvent.click(screen.getByRole('button', { name: 'Make the blockout' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    call: 'POST /api/shots/shot_1/blockouts',
    body: {
      request:
        'Kai stands on the grate. The camera starts high above and cranes down to eye level.',
    },
  });
});

it('plays the newest one, changes the one shown, and guides renders with it', async () => {
  const sent = mount({ versions: [version(2), version(1)], guide_id: null, guide_problem: null });
  expect(await screen.findByLabelText('Blockout 2, color')).toHaveAttribute('src', '/api/files/c2');
  fireEvent.click(screen.getByRole('button', { name: 'Depth' }));
  expect(screen.getByLabelText('Blockout 2, depth')).toHaveAttribute('src', '/api/files/d2');
  fireEvent.click(screen.getByRole('button', { name: '1' }));
  expect(screen.getByLabelText('Blockout 1, color')).toBeVisible();
  const change = screen.getByRole('button', { name: 'Change blockout 1' });
  expect(change).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/What to change/), { target: { value: 'Closer.' } });
  fireEvent.click(screen.getByRole('checkbox'));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    call: 'PUT /api/shots/shot_1/guide',
    body: { blockout_id: 'blk_1' },
  });
  await waitFor(() => expect(change).toBeEnabled());
  fireEvent.click(change);
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]!.body).toEqual({ request: 'Closer.', from_id: 'blk_1' });
});

it('shows how far it is, what the checks found, and how to fit it to the shot', async () => {
  mount({
    versions: [
      version(2, { status: 'drawing', progress: 0.4 }),
      version(1, {
        notes: ['At 1.0 s the camera is inside the wall.'],
        tips: ['The face of Kai is at most about 40 pixels wide.'],
      }),
    ],
    guide_id: 'blk_1',
    guide_problem: 'Blockout 1 was drawn for another length.',
  });
  expect(await screen.findByRole('status')).toHaveTextContent('Blockout 2: drawing it, 40%');
  expect(screen.getByRole('button', { name: 'Fit to the shot' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Start a new one' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '1 (guide)' }));
  expect(screen.getByText(/camera is inside the wall/)).toBeVisible();
  expect(screen.getByText(/at most about 40 pixels wide/)).toBeVisible();
  expect(screen.getByRole('checkbox')).toBeChecked();
});

it('plays the scene live, through the shot’s camera or a free one', async () => {
  mount({ versions: [version(1)], guide_id: null, guide_problem: null });
  fireEvent.click(await screen.findByRole('button', { name: 'Look around in 3D' }));
  expect(await screen.findByLabelText('Blockout 1, live in 3D')).toBeVisible();
  expect(player.looks.at(-1)).toBe('film');
  fireEvent.click(screen.getByRole('button', { name: 'Free camera' }));
  expect(player.looks.at(-1)).toBe('free');
  fireEvent.change(screen.getByLabelText('Time in the shot'), { target: { value: '2.5' } });
  expect(player.times.at(-1)).toBe(2.5);
  fireEvent.click(screen.getByRole('button', { name: 'Color' }));
  expect(screen.getByLabelText('Blockout 1, color')).toBeVisible();
  expect(player.closed).toBe(1);
});
