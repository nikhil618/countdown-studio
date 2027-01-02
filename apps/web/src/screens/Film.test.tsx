import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import type { Film } from '@studio/shared';
import { makeRouter } from '../router';
import { useCurrent } from '../state';

let film: Film;
let sent: { call: string; body: unknown }[];
/** Runs the player's clock forward. */
let frames: FrameRequestCallback[];

beforeEach(() => {
  const own_trim = { trim_start_s: 0, trim_end_s: 0 };
  const clip = {
    ...own_trim,
    own_trim,
    clip_s: 4,
    sound_shift_s: 0,
    join_start: null,
    join_end: null,
  };
  const shot = { description: 'Rain falls.', takes: 0, clip: null, length_s: 2 };
  film = {
    project_id: 'prj_1',
    frame_shape: '16:9',
    shots: [
      { ...shot, shot_id: 'a', code: 'S1-C1', title: 'Rain' },
      {
        ...shot,
        ...{ shot_id: 'b', code: 'S1-C2', title: 'Kai', takes: 1, length_s: 4 },
        clip: { ...clip, job_id: 'job_b', url: '/api/files/b', chosen: false },
      },
      { ...shot, shot_id: 'c', code: 'S1-C3', title: 'The claw' },
    ],
    length_s: 8,
    record: {
      ...{ takes: 6, deleted: 2, shots_chosen: 1, per_chosen_shot: 6, gpu_seconds: 600 },
      reasons: [{ reason: 'deformed', takes: 2 }],
    },
  };
  sent = [];
  frames = [];
  useCurrent.setState({ projectId: 'prj_1' });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockReturnValue();
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => (frames = []));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]!;
      const method = init?.method ?? 'GET';
      if (method !== 'GET')
        sent.push({
          call: `${method} ${path}`,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
      if (path.endsWith('/upscale')) {
        film.shots[1]!.clip!.upscale = { state: 'busy', note: null };
        return Response.json([]);
      }
      if (path.endsWith('/cut/latest')) {
        for (const s of film.shots) {
          if (s.latest) Object.assign(s.clip!, { job_id: s.latest.job_id, chosen: true });
          delete s.latest;
        }
        return Response.json(film);
      }
      if (path.endsWith('/film')) return Response.json(film);
      if (path === '/api/jobs/job_b/trim') {
        const t = sent.at(-1)!.body as { trim_start_s: number; trim_end_s: number };
        Object.assign(film.shots[1]!.clip!, t, { own_trim: t });
        film.shots[1]!.length_s = 4 - t.trim_start_s - t.trim_end_s;
        return Response.json(t);
      }
      return Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/film'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useCurrent.setState({ projectId: undefined });
});

let clock = performance.now() + 1e6;
const tick = (ms: number) => {
  act(() => {
    for (const f of frames.splice(0)) f((clock += ms));
  });
};
const now = () => screen.getByRole('button', { current: true }).getAttribute('aria-label');

it('sums up the film and how many takes a shot needs', async () => {
  expect(
    await screen.findByText('0 of 3 shots chosen, 1 more with a take, 0:08 long'),
  ).toBeVisible();
  expect(screen.getByText('6 takes per chosen shot')).toBeVisible();
  expect(screen.getByText(/Deleted for: deformed \(2\)/)).toBeVisible();
  expect(screen.getByText('S1-C1 · Not rendered yet')).toBeVisible();
});

it('plays a card for its length, then the clip, then the next card, and stops', async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
  for (let i = 0; i < 9; i++) tick(1000);
  await waitFor(() => expect(now()).toContain('S1-C2'));
  const video = screen.getByLabelText<HTMLVideoElement>('S1-C2, Kai');
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
  // The clip's own time decides when it is over.
  video.currentTime = 2;
  tick(16);
  expect(now()).toContain('S1-C2');
  video.currentTime = 4;
  tick(16);
  await waitFor(() => expect(now()).toContain('S1-C3'));
  for (let i = 0; i < 9; i++) tick(1000);
  expect(await screen.findByRole('button', { name: 'Play' })).toBeVisible();
  expect(screen.getByText('0:08 / 0:08')).toBeVisible();
});

it('trims at the moment on screen, or by typing seconds', async () => {
  fireEvent.click(await screen.findByRole('button', { name: /S1-C2, Kai/ }));
  fireEvent.change(screen.getByLabelText('Place in the film'), { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start here' }));
  expect(await screen.findByText('Plays 3.00 s of 4.00 s')).toBeVisible();
  const end = screen.getByLabelText('Cut at the end (s)');
  fireEvent.change(end, { target: { value: '0.5' } });
  fireEvent.blur(end);
  expect(await screen.findByText('Plays 2.50 s of 4.00 s')).toBeVisible();
  expect(sent.map((x) => x.body)).toEqual([
    { trim_start_s: 1, trim_end_s: 0 },
    { trim_start_s: 1, trim_end_s: 0.5 },
  ]);
  expect(screen.getByRole('button', { name: 'Undo trims' })).toBeVisible();
});

it('shows a card in place of a clip the browser can’t play', async () => {
  fireEvent.click(await screen.findByRole('button', { name: /S1-C2, Kai/ }));
  fireEvent.error(screen.getByLabelText('S1-C2, Kai'));
  expect(await screen.findByText('S1-C2 · This clip can’t be played')).toBeVisible();
});

it('leaves the ends a join cuts alone, and saves only the user’s own trims', async () => {
  Object.assign(film.shots[1]!.clip!, {
    ...{ trim_start_s: 1, join_start: 'joined', own_trim: { trim_start_s: 0.5, trim_end_s: 0 } },
  });
  fireEvent.click(await screen.findByRole('button', { name: /S1-C2, Kai/ }));
  expect(await screen.findByText(/plays as one take with the shot before it/)).toBeVisible();
  expect(screen.getByLabelText('Cut at the start (s)')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Start here' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Undo trims' })).toBeNull();
  const end = screen.getByLabelText('Cut at the end (s)');
  fireEvent.change(end, { target: { value: '0.25' } });
  fireEvent.blur(end);
  await waitFor(() => expect(sent[0]?.body).toEqual({ trim_start_s: 0.5, trim_end_s: 0.25 }));
});

it('puts all latest takes in the cut, after showing which choices it replaces', async () => {
  const b = film.shots[1]!;
  b.clip!.chosen = true;
  b.latest = { job_id: 'job_b2', draft: true };
  fireEvent.click(await screen.findByRole('button', { name: 'Use all latest takes' }));
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('replaces the take you chose for 1 shot');
  expect(dialog).toHaveTextContent('S1-C2');
  expect(dialog).toHaveTextContent('1 of the latest takes is a draft');
  expect(sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Use 1 latest take' }));
  expect(await screen.findByText('Every take in the cut is the latest')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(sent).toEqual([{ call: 'POST /api/projects/prj_1/cut/latest', body: null }]);
});

it('upscales every clip once you confirm', async () => {
  film.shots[1]!.clip!.upscale = { state: 'can', note: null, flash: true };
  fireEvent.click(await screen.findByRole('button', { name: 'Upscale the film' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('1 of them is a newest take');
  expect(sent).toEqual([]);
  fireEvent.change(screen.getByLabelText('Upscale with'), { target: { value: 'flash' } });
  fireEvent.click(screen.getByRole('button', { name: 'Upscale 1 clip' }));
  expect(await screen.findByText('0 of 1 clip in full HD, 1 on the way')).toBeVisible();
  expect(sent[0]!).toEqual({ call: 'POST /api/projects/prj_1/upscale', body: { method: 'flash' } });
  expect(screen.getByRole('button', { name: 'Stop upscaling' })).toBeEnabled();
});
