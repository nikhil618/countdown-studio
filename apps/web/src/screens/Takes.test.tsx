import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { makeRouter } from '../router';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const t = '2026-12-22T00:00:00Z';
const shot = {
  id: 'shot_1',
  project_id: 'prj_1',
  code: 'S1-C1',
  position: 0,
  part: 'Opening',
  title: 'The stalk',
  description: 'Kai runs home.',
  duration_s: 6,
  status: 'draft',
  prompt_sections: { refmap: 'Create a 6-second 16:9 video.', action: 'Old words <Subject 4>.' },
  refs: [],
  staging: null,
  card: null,
  card_stale: null,
  cut_job_id: null,
  join: null,
  hold_look: false,
  revision: 3,
  created_at: t,
  updated_at: t,
};
const project = {
  project: {
    id: 'prj_1',
    name: 'The Countdown',
    story: '',
    direction: '',
    frame_shape: '16:9',
    revision: 1,
    created_at: t,
    updated_at: t,
    counts: { shots: 1, rendered: 0 },
  },
  parts: [],
  shots: [shot],
  assets: [],
};

/** Opens the screen with renders refused for the given reasons. */
function mount(codes: string[], takes: { id: string }[] = [], shots = [shot]) {
  const sent: { call: string; body: string }[] = [];
  const problems = codes.map((code) => ({ code, message: `Refused: ${code}` }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]!;
      const method = init?.method ?? 'GET';
      if (method !== 'GET') sent.push({ call: `${method} ${path}`, body: String(init?.body) });
      if (path.endsWith('/upscale'))
        return Response.json({ detail: 'Not needed here' }, { status: 400 });
      if (method === 'DELETE') {
        const gone = (JSON.parse(String(init?.body)) as { job_ids: string[] }).job_ids;
        takes = takes.filter((x) => !gone.includes(x.id));
        return Response.json(shot);
      }
      if (path === '/api/shots/shot_1/submit')
        return Response.json({ detail: { ...problems[0], problems } }, { status: 400 });
      const routes: Record<string, unknown> = {
        '/api/shots/shot_1': shot,
        '/api/projects/prj_1': { ...project, shots },
        '/api/shots/shot_1/takes': takes,
        '/api/shots/shot_1/preflight': {
          shot_id: 'shot_1',
          code: 'S1-C1',
          ok: false,
          problems,
          warnings: [],
        },
        '/api/shots/shot_1/write-prompt': {
          prompt_sections: { refmap: 'Create a 6-second 16:9 video.', action: 'Fresh words.' },
          revision: shot.revision,
          chars: 40,
          rewritten: false,
          problems: [],
          warnings: [],
        },
      };
      return path in routes
        ? Response.json(routes[path])
        : shots.some((s) => path === `/api/shots/${s.id}`)
          ? Response.json(shots.find((s) => path === `/api/shots/${s.id}`))
          : path.endsWith('/takes')
            ? Response.json([])
            : Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/direct/shot_1/takes'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return sent;
}

it('writes a new prompt to look over when the saved one no longer fits', async () => {
  const sent = mount(['UNKNOWN_SUBJECT']);
  fireEvent.click(await screen.findByRole('button', { name: 'Render take 1' }));
  expect(await screen.findByDisplayValue('Fresh words.')).toBeInTheDocument();
  expect(screen.getByText(/no longer fits this shot, so here is a new one/)).toBeInTheDocument();
  // Nothing is saved or rendered by itself.
  expect(sent.map((s) => s.call)).toEqual([
    'POST /api/shots/shot_1/submit',
    'POST /api/shots/shot_1/write-prompt',
  ]);

  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  expect(await screen.findByText('Old words <Subject 4>.')).toBeInTheDocument();
  expect(screen.queryByText(/no longer fits this shot/)).toBeNull();
});

it('drops the replacement once the prompt is fixed somewhere else', async () => {
  mount(['UNKNOWN_SUBJECT']);
  fireEvent.click(await screen.findByRole('button', { name: 'Render take 1' }));
  expect(await screen.findByDisplayValue('Fresh words.')).toBeInTheDocument();
  // The prompt is fixed and saved in the shot's chat.
  const was = { prompt_sections: shot.prompt_sections, revision: shot.revision };
  Object.assign(shot, {
    prompt_sections: { refmap: 'Create a 6-second 16:9 video.', action: 'Chat words.' },
    revision: 4,
  });
  try {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    expect(await screen.findByText('Chat words.')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Fresh words.')).toBeNull();
    expect(screen.queryByText(/no longer fits this shot/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByDisplayValue('Chat words.')).toBeInTheDocument();
  } finally {
    Object.assign(shot, was);
    focusManager.setFocused(undefined);
  }
});

it('does not write one when something else is also in the way', async () => {
  const sent = mount(['UNKNOWN_SUBJECT', 'BAD_DURATION']);
  fireEvent.click(await screen.findByRole('button', { name: 'Render take 1' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  await waitFor(() => expect(screen.getAllByText(/Refused: UNKNOWN_SUBJECT/)).toHaveLength(2));
  expect(sent).toHaveLength(1);
});

const take = (id: string) => ({
  id,
  kind: 'shot_video',
  project_id: 'prj_1',
  shot_id: 'shot_1',
  shot_code: 'S1-C1',
  workflow_id: 'wf_1',
  workflow_name: 'H3',
  workflow_version: 1,
  pod_id: null,
  pod_name: null,
  status: 'succeeded',
  seed: 1,
  width: 1280,
  height: 720,
  frames: null,
  prompt: '',
  error: null,
  outputs: [],
  note: '',
  gpu_seconds: null,
  cost: null,
  created_at: t,
  started_at: null,
  render_started_at: null,
  finished_at: null,
  attempts: 0,
  models_switched: false,
  pinned_pod_id: null,
  batch_id: null,
  label: 'S1-C1',
  type: 'shot',
  build_id: null,
  waiting_reason: null,
  clip_check: null,
  has_data: true,
  joins: null,
});

it('deletes one take, then all of them, and keeps the shot', async () => {
  // Newest first, as the studio sends them.
  const sent = mount([], ['job_3', 'job_2', 'job_1'].map(take));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete take 3' }));
  expect(screen.getByText(/clip file stays on your disk/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
  expect(sent).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Delete take 3' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete take' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete all 2 takes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete takes' }));
  expect(await screen.findByText(/has no takes yet/)).toBeInTheDocument();
  expect(sent).toEqual([
    { call: 'DELETE /api/shots/shot_1/takes', body: '{"job_ids":["job_3"]}' },
    { call: 'DELETE /api/shots/shot_1/takes', body: '{"job_ids":["job_2","job_1"]}' },
  ]);
});

it('makes a part of a take again, away from the frames a joined shot shares', async () => {
  const joined = {
    ...take('job_1'),
    ...{ frames: 124, prompt: 'Rain falls.', fast: true },
    outputs: [
      { url: '/c.mp4', sha256: 'x', mime: 'video/mp4', filename: 'c.mp4', bytes: 1, name: null },
    ],
    joins: { after: { job_id: 'job_0', shot_id: 'shot_0' }, before: null, look: null },
  };
  const part = { ...joined, id: 'job_2', part: { job_id: 'job_1', first: 48, last: 71 } };
  const sent = mount([], [part, joined]);
  expect(await screen.findByText(/Only 2.0 to 3.0 s were made again/)).toHaveTextContent('take 1');
  expect(screen.getAllByText(/faster attention/)).toHaveLength(2);
  fireEvent.click(screen.getAllByRole('button', { name: 'Redo a part' })[1]!);
  const box = within(screen.getByRole('region', { name: 'Redo a part of take 1' }));
  const go = box.getByRole('button', { name: 'Make this part again' });
  // It opens on the first second that isn't shared.
  expect(go).toBeEnabled();
  fireEvent.change(box.getByLabelText('From, seconds'), { target: { value: '0.5' } });
  expect(box.getByText(/Stay between 0.92 and 5.17 seconds/)).toBeInTheDocument();
  expect(go).toBeDisabled();
  fireEvent.change(box.getByLabelText('From, seconds'), { target: { value: '2' } });
  fireEvent.change(box.getByLabelText('To, seconds'), { target: { value: '3' } });
  fireEvent.change(box.getByLabelText(/Prompt for this part/), {
    target: { value: 'Rain stops.' },
  });
  fireEvent.click(go);
  await waitFor(() =>
    expect(sent).toEqual([
      {
        call: 'POST /api/jobs/job_1/redo-part',
        body: '{"first":48,"last":71,"prompt":"Rain stops."}',
      },
    ]),
  );
});

it('renders a draft, and upscales the picked take', async () => {
  const clip = { sha256: 'x', mime: 'video/mp4', filename: 'c.mp4', bytes: 1, name: null };
  const plain = {
    ...take('job_1'),
    ...{
      frames: 124,
      has_data: true,
      width: 960,
      height: 544,
      draft: true,
      outputs: [{ ...clip, url: '/c.mp4' }],
    },
  };
  const up = { job_id: 'job_9', status: 'succeeded', width: 1920, height: 1088, url: '/big.mp4' };
  const upscaled = { ...up, error: null, waiting_reason: null, cost: 0.02 };
  const sent = mount([], [{ ...plain, id: 'job_2', upscaled } as never, plain]);
  expect(await screen.findByText(/Upscaled to 1920×1088 for \$0.02/)).toBeVisible();
  expect(screen.getAllByText(/, draft/)).toHaveLength(2);
  expect(screen.getByLabelText('Take 2')).toHaveAttribute('src', '/big.mp4');
  fireEvent.click(screen.getByRole('button', { name: 'Show the original' }));
  expect(screen.getByLabelText('Take 2')).toHaveAttribute('src', '/c.mp4');
  fireEvent.click(screen.getByRole('button', { name: 'Upscale to 1920×1088' }));
  await waitFor(() => expect(sent.at(-1)?.call).toBe('POST /api/jobs/job_1/upscale'));
  fireEvent.click(screen.getByRole('checkbox', { name: /^Draft/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Render take 3' }));
  await waitFor(() => expect(sent.at(-1)?.call).toBe('POST /api/shots/shot_1/submit'));
  expect(JSON.parse(sent.at(-1)!.body)).toMatchObject({
    draft: true,
    size: { width: 960, height: 544 },
  });
});

it('upscales with FlashVSR, also a take with no saved latent', async () => {
  const clip = { sha256: 'x', mime: 'video/mp4', filename: 'c.mp4', bytes: 1, name: null };
  const size = { frames: 124, width: 1344, height: 768, outputs: [{ ...clip, url: '/c.mp4' }] };
  const sent = mount([], [{ ...take('job_1'), ...size, has_data: false } as never]);
  const how = await screen.findByLabelText<HTMLSelectElement>('Upscale with');
  expect([...how.options].map((o) => o.value)).toEqual(['flash', 'flash_best', 'flash_action']);
  fireEvent.change(how, { target: { value: 'flash_best' } });
  fireEvent.click(screen.getByRole('button', { name: 'Upscale to 2688×1536' }));
  await waitFor(() => expect(sent.at(-1)?.call).toBe('POST /api/jobs/job_1/upscale'));
  expect(JSON.parse(sent.at(-1)!.body)).toEqual({ method: 'flash_best' });
});

it('queues a shot that can’t render yet on hold', async () => {
  const sent = mount(['NO_PICTURE']);
  fireEvent.click(await screen.findByRole('button', { name: 'Queue it on hold' }));
  await vi.waitFor(() => expect(sent.map((s) => s.call)).toEqual(['POST /api/shots/shot_1/hold']));
});

it('goes to the shot before or after, and stops at both ends', async () => {
  const second = { ...shot, id: 'shot_2', code: 'S1-C2', position: 1, title: 'The grab' };
  mount([], [], [shot, second]);
  const previous = () => screen.getByRole('button', { name: /Previous shot/ });
  const next = () => screen.getByRole('button', { name: /Next shot/ });
  await screen.findByText(/S1-C1 has no takes yet/);
  expect(previous()).toBeDisabled();
  fireEvent.click(next());
  await screen.findByText(/S1-C2 has no takes yet/);
  expect(screen.getByLabelText('Choose a shot')).toHaveValue('shot_2');
  expect(next()).toBeDisabled();
  // The pressed button turned off, so the other one has the focus.
  expect(previous()).toHaveFocus();
  fireEvent.click(previous());
  await screen.findByText(/S1-C1 has no takes yet/);
  expect(next()).toHaveFocus();
});
