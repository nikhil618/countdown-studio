import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Film, FilmExport } from '@studio/shared';
import { FilmExports } from './FilmExports';

let items: FilmExport[];
let sent: string[];

const made: FilmExport = {
  ...{ id: 'exp_1', project_id: 'prj_1', name: 'The Countdown 2026-12-23 14.05.mp4' },
  ...{ status: 'done', progress: 1, length_s: 251, shots: 31, cards: 30, bytes: 48e6 },
  ...{ error: null, created_at: '2026-12-23T14:05:00.000Z', url: '/api/exports/exp_1/file' },
};
const film = {
  project_id: 'prj_1',
  frame_shape: '16:9',
  shots: [{ clip: null }, { clip: null }],
  length_s: 251,
} as Film;

beforeEach(() => {
  items = [made];
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET')
        sent.push(`${method} ${url}${init?.body ? ` ${String(init.body)}` : ''}`);
      if (method === 'POST') {
        const e: FilmExport = { ...made, id: 'exp_2', status: 'running', progress: 0.4, url: null };
        items = [{ ...e, name: 'The Countdown (2).mp4' }, ...items];
        return Response.json(items[0], { status: 201 });
      }
      if (method === 'DELETE') {
        items = items.filter((e) => !url.endsWith(e.id));
        return new Response(null, { status: 204 });
      }
      return Response.json(items);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FilmExports film={film} />
    </QueryClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('exports the film, shows how far it is, and can stop it', async () => {
  expect(
    screen.getByText('One file, 4:11 long, with 2 title cards for missing shots'),
  ).toBeVisible();
  const size = screen.getByLabelText<HTMLSelectElement>('Export size');
  expect(size.value).toBe('usual');
  fireEvent.change(size, { target: { value: 'hd' } });
  expect(screen.getByText(/0 of 2 shots upscaled/)).toBeVisible();
  fireEvent.click(await screen.findByRole('button', { name: 'Export to MP4' }));
  const bar = await screen.findByLabelText<HTMLProgressElement>('Exporting The Countdown (2).mp4');
  expect(bar.value).toBe(40);
  expect(screen.getByRole('button', { name: 'Export to MP4' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
  expect(sent).toEqual([
    'POST /api/projects/prj_1/exports {"size":"hd"}',
    'DELETE /api/exports/exp_2',
  ]);
});

it('plays, downloads and deletes a finished export', async () => {
  expect(await screen.findByText('4:11, 48 MB, 1 of 31 shots rendered')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
    'href',
    '/api/exports/exp_1/file?download',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(screen.getByRole('dialog').querySelector('video')).toHaveAttribute('src', made.url);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Delete export' }));
  await waitFor(() => expect(screen.queryByText(made.name)).toBeNull());
  expect(sent).toEqual(['DELETE /api/exports/exp_1']);
});
