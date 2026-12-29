import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import type { Shot } from '@studio/shared';
import { makeRouter } from '../router';
import { PlaceWarning } from './Direct';
import { useCurrent } from '../state';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Chat addresses asked for, with their query. */
let asked: string[] = [];
/** What the library holds. */
let library: unknown[] = [];
/** Request bodies sent. */
let bodies: string[] = [];
afterEach(() => {
  asked = [];
  library = [];
  bodies = [];
});

const t = '2026-12-18T00:00:00Z';
const shot = {
  id: 'shot_1',
  project_id: 'prj_1',
  code: 'S1-C1',
  position: 0,
  part: 'Opening',
  title: 'The stalk',
  description: 'Kai runs home.',
  duration_s: 10,
  status: 'draft',
  prompt_sections: null,
  refs: [],
  staging: null,
  card: null,
  card_stale: null,
  cut_job_id: null,
  join: null,
  hold_look: false,
  revision: 1,
  created_at: t,
  updated_at: t,
};
const detail = {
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
/** A finished take. */
const finished = {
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
};
const proposal = {
  id: 'prop_1',
  shot_id: 'shot_1',
  shot_code: 'S1-C1',
  turn_id: 'turn_1',
  kind: 'revise_shot',
  reason: 'Show the threat',
  before: { description: 'Kai runs home.' },
  after: { description: 'Two red eyes follow Kai home.' },
  status: 'pending',
  created_at: t,
  decided_at: null,
};
const history = {
  running: false,
  tokens: { input: 1200, output: 300 },
  turns: [
    {
      turn_id: 'turn_1',
      user: 'Make the threat visible',
      shot_id: 'shot_1',
      reply: 'I suggested a change.',
      steps: [{ tool: 'revise_shot', label: 'Suggested a change to S1-C1', ok: true }],
      proposals: [proposal],
      note: null,
      created_at: t,
      compacted: false,
    },
  ],
};
const llm = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  small_model: 'same',
  key_env: 'ANTHROPIC_API_KEY',
  effort: 'high',
  max_steps: 12,
  experimental: true,
  key_set: true,
};

function mount(
  hist: unknown = history,
  film?: unknown,
  project = detail,
  view?: unknown,
  boards?: unknown,
  takes: unknown[] = [],
) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]!;
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (path.includes('/chat/')) asked.push(url);
      if (typeof init?.body === 'string') bodies.push(init.body);
      if (init?.method === 'DELETE') {
        project = { ...project, shots: project.shots.filter((s) => !path.endsWith(s.id)) };
        return new Response(null, { status: 204 });
      }
      if (init?.method === 'PUT' && path.includes('/assets/')) {
        const a = { asset_id: 'ast_c', kind: 'character', name: 'Hunter creature' };
        const used = { ...a, also: ['The creature'], version: 1, latest_version: 1, url: '/x' };
        project = { ...project, assets: [used] as never };
        return Response.json(project.assets);
      }
      const routes: Record<string, unknown> = {
        '/api/library': library,
        '/api/health': {
          ok: true,
          service: 's',
          version: '0',
          uptime_s: 1,
          pods: { total: 0, working: 0 },
        },
        '/api/projects/prj_1': project,
        // Without a shot in the address, it is the Whole film chat.
        '/api/projects/prj_1/chat/history': url.includes('shot_id=') ? hist : (film ?? hist),
        '/api/projects/prj_1/chat/fresh': { cleared: 1 },
        '/api/director/model': llm,
        '/api/shots/shot_1/takes': takes,
        ...(view ? { '/api/shots/shot_1/render': view } : {}),
        ...(boards ? { '/api/shots/shot_1/storyboards': boards } : {}),
        '/api/shots/shot_1/cut': shot,
        '/api/projects/prj_1/shots': { shots: [{ ...shot, id: 'shot_9', title: 'Then' }] },
        '/api/shots/shot_1/join': shot,
        '/api/shots/shot_1': project.shots[0],
        '/api/projects/prj_1/chat/proposals/prop_1/accept': {
          proposal: { ...proposal, status: 'accepted' },
          shot: { ...shot, description: 'Two red eyes follow Kai home.', revision: 2 },
        },
      };
      return path in routes
        ? Response.json(routes[path])
        : Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  useCurrent.setState({ projectId: 'prj_1', shotByProject: {}, chatByProject: {} });
  const router = createRouter({
    routeTree: makeRouter().routeTree,
    history: createMemoryHistory({ initialEntries: ['/direct'] }),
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

describe('Direct screen', () => {
  it('shows the chat with a suggestion and accepts it', async () => {
    const calls = mount();
    expect(await screen.findByText('Make the threat visible')).toBeInTheDocument();
    expect(screen.getByText('Suggested a change to S1-C1')).toBeInTheDocument();
    expect(screen.getByText('Two red eyes follow Kai home.')).toBeInTheDocument();
    expect(screen.getByLabelText('About S1-C1, The stalk')).toBeInTheDocument();
    expect(screen.getByText('1k tokens in, 300 out so far')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Accept change' }));
    await waitFor(() =>
      expect(calls).toContain('POST /api/projects/prj_1/chat/proposals/prop_1/accept'),
    );
  });

  const two = {
    ...detail,
    shots: [
      shot,
      {
        ...shot,
        ...{ id: 'shot_2', code: 'S1-C2', title: 'The grab' },
        join: {
          ...{ kind: 'continues', prev_shot_id: 'shot_1', state: 'ready' },
          note: 'Render S1-C2 and it starts on the last frames of S1-C1.',
        },
      },
    ],
  } as unknown as typeof detail;
  const body = () => JSON.parse(bodies.at(-1)!) as Record<string, unknown>;

  it('adds a shot after or before another as one take with it, or between two', async () => {
    const calls = mount(history, undefined, two);
    const fill = () => {
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Then' } });
      fireEvent.change(screen.getByLabelText('What happens'), { target: { value: 'He runs.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add shot' }));
    };
    fireEvent.click(await screen.findByRole('button', { name: 'Add shot after' }));
    expect(screen.getByText(/S1-C1 and S1-C2 play as one take now/)).toBeVisible();
    fill();
    await waitFor(() => expect(calls).toContain('POST /api/projects/prj_1/shots'));
    expect(body()).toMatchObject({
      ...{ after_shot_id: 'shot_1', one_take: true },
      shots: [{ part: 'Opening', title: 'Then', description: 'He runs.', duration_s: 5 }],
    });
    expect(body().before_shot_id).toBeUndefined();

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add shot' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Add shot before' }));
    expect(screen.queryByLabelText(/One take with S1-C1 and/)).toBeNull();
    fireEvent.click(screen.getByLabelText(/A new view/));
    fill();
    await waitFor(() =>
      expect(body()).toMatchObject({ before_shot_id: 'shot_1', one_take: false }),
    );

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add shot' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Add shot after' }));
    fireEvent.click(screen.getByLabelText(/One take with S1-C1 and S1-C2/));
    fill();
    await waitFor(() =>
      expect(body()).toMatchObject({ after_shot_id: 'shot_1', before_shot_id: 'shot_2' }),
    );
  });

  const take = (job_id: string, number = 1) => ({
    ...{ job_id, number, in_cut: true, has_data: true },
    picture_url: `/api/jobs/${job_id}/frame?n=0`,
  });
  const seam = {
    ...{ shot_id: 'shot_2', code: 'S1-C2', title: 'The grab', take: take('job_2', 4) },
    ...{ state: 'cut', theirs: false, note: 'It ends with a cut.', fits: null, clip_url: null },
    coming: false,
  };
  const steps = ['Waiting for a pod', 'Sending', 'Rendering', 'Saving the take', 'Checking'];
  const page = (over: object) => ({
    ...{ shot_id: 'shot_1', take: null, before: null, after: seam, handoff: null, job: null },
    run: null,
    plan: {
      starts: 'With a cut',
      ends: 'With a cut',
      size: null,
      workflow: 'H3, v7',
      seed: null,
      look: null,
    },
    ...over,
  });

  it('sets the open shot’s own end, and only shows what the shot beside it set', async () => {
    const calls = mount(history, undefined, two, page({}));
    const ends = await screen.findByRole('group', { name: 'How S1-C1 ends' });
    expect(screen.getByRole('img', { name: 'S1-C1 to S1-C2: Cut' })).toBeVisible();
    expect(screen.queryByRole('group', { name: 'How S1-C1 starts' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Play across the join' })).toBeDisabled();
    fireEvent.click(within(ends).getByRole('button', { name: 'End on S1-C2' }));
    await waitFor(() => expect(calls).toContain('PUT /api/shots/shot_1/join'));
    expect(body()).toEqual({ end: true });

    cleanup();
    mount(history, undefined, two, page({ after: { ...seam, take: null } }));
    expect(await screen.findByRole('button', { name: 'End on S1-C2' })).toBeDisabled();

    cleanup();
    const theirs = { ...seam, theirs: true, state: 'ready', note: 'Render S1-C2.' };
    mount(history, undefined, two, page({ after: theirs }));
    expect(await screen.findByText(/S1-C2 carries on from this shot/)).toBeVisible();
    expect(screen.queryByRole('group', { name: 'How S1-C1 ends' })).toBeNull();
    expect(screen.getByRole('img', { name: 'S1-C1 to S1-C2: To render' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open S1-C2' }));
    expect(await screen.findByLabelText('About S1-C2, The grab')).toBeInTheDocument();
  });

  it('plays across a join, and puts a take that fits in the cut', async () => {
    const joined = { ...seam, state: 'joined', clip_url: '/api/jobs/job_1/into/job_2' };
    mount(history, undefined, two, page({ after: joined, take: take('job_1') }));
    fireEvent.click(await screen.findByRole('button', { name: 'Play across the join' }));
    const player = screen.getByLabelText('The join between two takes');
    expect(player).toHaveAttribute('src', '/api/jobs/job_1/into/job_2');

    // Two seconds on each side of the join, at 24 frames a second.
    const video = player as HTMLVideoElement;
    video.pause = vi.fn();
    const press = (name: string) => {
      fireEvent.click(screen.getByRole('button', { name }));
      fireEvent.timeUpdate(video);
      return Math.floor(video.currentTime * 24);
    };
    expect(press('Switch across the join')).toBe(47);
    expect(video.pause).toHaveBeenCalled();
    expect(screen.getByText('Last frame before the join')).toBeVisible();
    expect(press('Switch across the join')).toBe(48);
    expect(screen.getByText('First frame after the join')).toBeVisible();
    expect(press('Frame forward')).toBe(49);
    expect(press('Frame back')).toBe(48);
    fireEvent.click(screen.getByLabelText('Loop'));
    expect(video.loop).toBe(true);
    fireEvent.ended(player);
    expect(screen.queryByLabelText('The join between two takes')).toBeNull();

    cleanup();
    const fits = { ...seam, state: 'ready', fits: { job_id: 'job_9', number: 2 } };
    const calls = mount(history, undefined, two, page({ after: fits }));
    fireEvent.click(await screen.findByRole('button', { name: 'Put take 2 in the cut' }));
    await waitFor(() => expect(calls).toContain('PUT /api/shots/shot_1/cut'));
    expect(body()).toEqual({ job_id: 'job_9' });
  });

  it('puts the newest take in the cut from the shot’s own buttons', async () => {
    const takes = [
      { ...finished, id: 'job_8' },
      { ...finished, id: 'job_7' },
    ];
    const calls = mount(history, undefined, detail, undefined, undefined, takes);
    fireEvent.click(await screen.findByRole('button', { name: 'Use take 2 in the cut' }));
    await waitFor(() => expect(calls).toContain('PUT /api/shots/shot_1/cut'));
    expect(body()).toEqual({ job_id: 'job_8' });

    cleanup();
    const chosen = { ...detail, shots: [{ ...shot, cut_job_id: 'job_8' }] };
    mount(history, undefined, chosen as never, undefined, undefined, takes);
    expect(await screen.findByText('Take 2 is in the cut')).toBeVisible();

    cleanup();
    mount();
    expect(await screen.findByRole('button', { name: 'Use in the cut' })).toBeDisabled();
  });

  it('follows a render step by step, and can stop it', async () => {
    const busy = {
      ...two,
      shots: [{ ...shot, status: 'running', prompt_sections: { action: 'x' } }, two.shots[1]!],
    } as unknown as typeof detail;
    const job = {
      ...{ id: 'job_5', busy: true, estimate: { seconds: 214, renders: 5 } },
      render_started_at: new Date(Date.now() - 91_000).toISOString(),
      steps: steps.map((name, i) => ({
        ...{ name, detail: `${name} detail` },
        state: i < 2 ? 'done' : i === 2 ? 'now' : 'todo',
      })),
    };
    const calls = mount(history, undefined, busy, page({ job }));
    expect(
      await screen.findByText(/1 min 3\d s of about 3 min 34 s, from the last 5 renders/),
    ).toBeVisible();
    // In the chat and beside the shot.
    for (const b of screen.getAllByRole('button', { name: 'Rendering' })) expect(b).toBeDisabled();
    for (const b of within(screen.getByRole('group', { name: /ends/ })).getAllByRole('button'))
      expect(b).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop this render' }));
    await waitFor(() => expect(calls).toContain('POST /api/jobs/job_5/cancel'));
  });

  it('switches holding the look for this shot, once it has a join of its own', async () => {
    mount(history, undefined, two, page({}));
    await screen.findByRole('group', { name: 'How S1-C1 ends' });
    expect(screen.queryByLabelText(/Hold the look/)).toBeNull();

    cleanup();
    const ready = { ...seam, state: 'ready', take: { ...take('job_2', 3), has_data: false } };
    mount(history, undefined, withPrompt('Kai runs.'), page({ after: ready }));
    fireEvent.click(await screen.findByLabelText(/Hold the look/));
    await waitFor(() => expect(body()).toEqual({ hold_look: true }));
    expect(screen.getByText(/S1-C2’s take 3 is read from its video/)).toBeVisible();
  });

  it('waits for the neighbour’s take before it can render', async () => {
    const waiting = { ...seam, state: 'waiting', take: null };
    mount(history, undefined, withPrompt('Kai runs.'), page({ after: waiting }));
    expect(
      await screen.findByRole('button', { name: 'No approved take for S1-C2' }),
    ).toBeDisabled();
  });

  it('sends the whole joined run at once, or queues behind a take that is coming', async () => {
    const waiting = { ...seam, state: 'waiting', take: null };
    const run = ['S1-C1', 'S1-C2'];
    const calls = mount(history, undefined, withPrompt('Kai runs.'), page({ after: waiting, run }));
    fireEvent.click(await screen.findByRole('button', { name: 'Render 2 joined shots' }));
    await waitFor(() => expect(calls).toContain('POST /api/shots/shot_1/submit-run'));

    cleanup();
    const coming = { ...waiting, coming: true };
    mount(history, undefined, withPrompt('Kai runs.'), page({ after: coming }));
    expect(await screen.findByRole('button', { name: 'Render this shot' })).toBeEnabled();
  });

  const refs = {
    ...proposal,
    kind: 'set_refs',
    before: { pictures: [], voices: [] },
    after: { pictures: ['Grate'], voices: [] },
    status: 'accepted',
  };
  const talk = (proposals: unknown[]) => ({
    ...history,
    turns: [{ ...history.turns[0]!, proposals }],
  });
  const withPrompt = (action: string) =>
    ({ ...detail, shots: [{ ...shot, prompt_sections: { action } }] }) as unknown as typeof detail;

  it('offers a storyboard first or the prompt directly, once the shot has pictures', async () => {
    const kai = {
      asset_id: 'ast_k',
      kind: 'character',
      name: 'Kai',
      role: 'picture',
      url: '/x',
      version: 1,
    };
    const ready = (more = {}) =>
      ({ ...detail, shots: [{ ...shot, refs: [kai], ...more }] }) as unknown as typeof detail;
    mount(history, undefined, ready());
    expect(await screen.findByRole('link', { name: 'Make a storyboard first' })).toHaveAttribute(
      'href',
      '/library/storyboards/shot_1',
    );

    cleanup();
    mount(history, undefined, ready());
    fireEvent.click(await screen.findByRole('button', { name: 'Write the prompt directly' }));
    await waitFor(() => expect(body().text).toBe('Write the prompt for S1-C1'));

    // One that carries on from the shot before opens on that take.
    cleanup();
    mount(history, undefined, ready({ join: { ...(two.shots[1]!.join! as object) } }));
    expect(await screen.findByRole('button', { name: 'Write the prompt for S1-C1' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Make a storyboard first' })).toBeNull();
  });

  it('offers a character’s own voice in one press', async () => {
    const june = { asset_id: 'ast_j', kind: 'character', name: 'June', url: '/x' };
    const voice = { asset_id: 'ast_v', kind: 'voice', name: 'VOICE_june', url: '/v' };
    const known = { also: [], version: 1, latest_version: 1 };
    mount(history, undefined, {
      ...detail,
      shots: [{ ...shot, refs: [{ ...june, role: 'picture', version: 1 }] }],
      assets: [
        { ...june, ...known, voice_id: 'ast_v' },
        { ...voice, ...known },
      ],
    } as unknown as typeof detail);
    fireEvent.click(await screen.findByRole('button', { name: 'Add the voice of June' }));
    await waitFor(() =>
      expect(body().refs).toEqual([
        { asset_id: 'ast_j', role: 'picture' },
        { asset_id: 'ast_v', role: 'voice' },
      ]),
    );
  });

  it('leaves storyboards and blockouts out until they are switched on', async () => {
    const kai = { asset_id: 'ast_k', kind: 'character', name: 'Kai', role: 'picture', url: '/x' };
    const ready = {
      ...detail,
      shots: [{ ...shot, refs: [{ ...kai, version: 1 }] }],
    } as unknown as typeof detail;
    llm.experimental = false;
    try {
      mount(history, undefined, ready);
      expect(
        await screen.findByRole('button', { name: 'Write the prompt for S1-C1' }),
      ).toBeVisible();
      expect(screen.queryByRole('link', { name: /storyboard/i })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Blockout' })).toBeNull();
    } finally {
      llm.experimental = true;
    }
    cleanup();
    mount(history, undefined, ready);
    expect(await screen.findByRole('region', { name: 'Blockout' })).toBeVisible();
  });

  it('keeps Thinking last and Send off while the Director answers', async () => {
    const running = {
      ...history,
      running: true,
      turns: [{ ...history.turns[0]!, reply: 'Reading the shot.' }],
    };
    mount(running);
    const mocked = globalThis.fetch;
    const line = (e: unknown) => `data: ${JSON.stringify(e)}\n\n`;
    let end = () => {};
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/accept')) {
        const turn = running.turns[0]!;
        turn.proposals = [{ ...proposal, status: 'accepted' }];
      }
      if (!url.includes('/chat/stream')) return mocked(url, init);
      const body = new ReadableStream({
        start(c) {
          const say = (e: unknown) => c.enqueue(new TextEncoder().encode(line(e)));
          say({ type: 'turn', turn_id: 'turn_1' });
          say({ type: 'text', text: 'Reading the shot.' });
          say({ type: 'proposal', proposal });
          end = () => c.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const thinking = await screen.findByText('Thinking');
    const accept = await screen.findByRole('button', { name: 'Accept change' });
    // The history holds the same turn; it shows once, with what they asked.
    expect(screen.getAllByText('Make the threat visible')).toHaveLength(1);
    const before = (el: Element) =>
      el.compareDocumentPosition(thinking) & Node.DOCUMENT_POSITION_FOLLOWING;
    expect(before(accept)).toBeTruthy();
    fireEvent.click(accept);
    // Marked at once, with nothing left to press twice, though the Director is still going.
    const accepted = await screen.findByText('Accepted');
    expect(screen.queryByRole('button', { name: 'Accept change' })).toBeNull();
    expect(screen.getAllByText('Make the threat visible')).toHaveLength(1);
    expect(before(accepted)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/^About S1-C1/), { target: { value: 'More rain' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible();
    end();
  });

  it('leaves a storyboard from before a fresh start behind its button', async () => {
    const kai = { asset_id: 'ast_k', kind: 'character', name: 'Kai', role: 'picture', url: '/x' };
    const ready = {
      ...detail,
      shots: [{ ...shot, refs: [{ ...kai, version: 1 }] }],
    } as unknown as typeof detail;
    const at = '2026-12-27T10:00:00.000Z';
    const panels = [1, 2, 3, 4].map((n) => ({
      ...{ moment: `${n} s`, caption: `Beat ${n}`, view: 'Rain', takes: [], picked: null },
    }));
    const board = { id: 'board_1', shot_id: 'shot_1', number: 1, request: '', panels };
    const boards = {
      versions: [
        { ...board, sheet_url: null, sheet_current: false, shot_changed: false, created_at: at },
      ],
      ...{ in_use: null, send: true, send_problem: null },
    };
    mount(history, undefined, ready, undefined, boards);
    expect(await screen.findByRole('link', { name: 'Carry on with it' })).toBeVisible();

    cleanup();
    const fresh = { fresh_after: 'turn_1', fresh_at: '2026-12-27T11:00:00.000Z' };
    mount({ ...history, ...fresh }, undefined, ready, undefined, boards);
    expect(await screen.findByRole('link', { name: 'Open the storyboard' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Carry on with it' })).toBeNull();
  });

  it('asks for a prompt before it offers to render', async () => {
    const calls = mount(talk([refs]));
    fireEvent.click(await screen.findByRole('button', { name: 'Write the prompt' }));
    await waitFor(() => expect(calls.some((c) => /^POST .*\/chat/.test(c))).toBe(true));
    expect(screen.queryByRole('button', { name: 'Render S1-C1' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Render this shot' })).toBeDisabled();
    expect(calls.some((c) => c.endsWith('/submit'))).toBe(false);
  });

  it('shows a suggested prompt in full and accepts it with edits', async () => {
    const long = `${'Rain falls. '.repeat(80)}The end.`;
    const prompt = {
      ...proposal,
      kind: 'set_prompt',
      before: { prompt_sections: null },
      after: { prompt_sections: { identity: '<Subject 1> is a grate.', action: long } },
    };
    mount(talk([{ ...refs, id: 'prop_0' }, prompt]));
    expect(await screen.findByText(long)).toBeInTheDocument();
    expect(
      screen.getByText('Accept the suggested prompt for S1-C1 to render it.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Write the prompt' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Render S1-C1' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    // The studio writes the identity from the library, so it stays as text.
    expect(screen.queryByRole('textbox', { name: 'IDENTITY' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'ACTION' }), {
      target: { value: 'Heavy rain.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Accept with my edits' }));
    await waitFor(() =>
      expect(bodies).toContain(
        JSON.stringify({
          prompt_sections: { identity: '<Subject 1> is a grate.', action: 'Heavy rain.' },
        }),
      ),
    );
  });

  it('shows the saved prompt above Render, and saves edits to it', async () => {
    // A prompt saved before suggestions existed: only the refs card is in the chat.
    const calls = mount(talk([refs]), undefined, withPrompt('Kai runs.'));
    expect(await screen.findByText('Kai runs.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render S1-C1' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('button', { name: 'Render S1-C1' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'ACTION' }), {
      target: { value: 'Kai sprints.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save prompt' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Render S1-C1' }));
    await waitFor(() => expect(calls).toContain('POST /api/shots/shot_1/submit'));
    expect(calls).toContain('PATCH /api/shots/shot_1');
    expect(bodies).toContain(
      JSON.stringify({ expected_revision: 1, prompt_sections: { action: 'Kai sprints.' } }),
    );
  });

  it('treats a new prompt as the one that renders, and can go back to the old one', async () => {
    const saved = {
      ...proposal,
      kind: 'set_prompt',
      status: 'accepted',
      before: { prompt_sections: { action: 'Kai jogs.' } },
      after: { prompt_sections: { action: 'Kai sprints.' }, auto: true },
    };
    const calls = mount(talk([saved]), undefined, withPrompt('Kai sprints.'));
    const card = await screen.findByRole('region', { name: 'Prompt for S1-C1' });
    expect(card).toHaveTextContent('Kai sprints.');
    expect(screen.getByRole('button', { name: 'Render S1-C1' })).toBeEnabled();
    expect(screen.queryByText(/This is the old prompt/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept prompt' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Go back to the old prompt' }));
    await waitFor(() =>
      expect(calls.some((c) => /^POST .*\/proposals\/.*\/restore$/.test(c))).toBe(true),
    );
  });

  it('sends Whole film to the shot’s chat to read the prompt before rendering', async () => {
    mount(talk([]), talk([refs]), withPrompt('Kai runs.'));
    fireEvent.click(await screen.findByRole('button', { name: 'Whole film' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Read the prompt and render S1-C1' }),
    );
    expect(await screen.findByRole('button', { name: 'Render S1-C1' })).toBeInTheDocument();
    expect(screen.getByText('Kai runs.')).toBeInTheDocument();
  });

  it('shows one build button when two steps asked for the same place', async () => {
    const step = (tool: string, name: string, description: string) => ({
      tool,
      label: tool,
      ok: true,
      needs: [{ name, kind: 'scene', description, shots: ['S1-C1'] }],
    });
    const steps = [
      step('plan_shot', 'Grate From Below', 'First words'),
      step('request_assets', 'grate from below', 'Later words'),
    ];
    mount({ ...history, turns: [{ ...history.turns[0]!, proposals: [], steps }] });
    expect(await screen.findByText('1 of 1 to build')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /^Build grate/i })).toHaveLength(1);
    expect(screen.getByText('Later words')).toBeInTheDocument();
  });

  it('uses a library asset under another name instead of building it', async () => {
    const need = {
      name: 'Hunter creature',
      kind: 'character',
      description: 'Long grey arm, hooked claws',
      shots: ['S1-C1'],
    };
    const asset = (id: string, name: string) => ({
      ...{ id, kind: 'character', name, notes: '', exact_words: '', tags: [] },
      ...{ current_version: 1, created_at: t, updated_at: t, projects: [], used_by: [] },
      latest: {
        ...{ version: 1, sha256: id, filename: 'a.png', mime: 'image/png', bytes: 1 },
        ...{ url: `/api/files/${id}`, created_at: t, views: [] },
      },
    });
    library = [asset('ast_kai', 'Kai'), asset('ast_c', 'The creature')];
    const steps = [{ tool: 'request_assets', label: 'x', ok: true, needs: [need] }];
    const calls = mount({ ...history, turns: [{ ...history.turns[0]!, proposals: [], steps }] });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Use one from the library for Hunter creature' }),
    );
    // The likeliest one comes first.
    const options = await screen.findAllByRole('radio');
    expect(options[0]!.closest('label')).toHaveTextContent('The creature');
    fireEvent.click(options[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Use The creature' }));
    expect(await screen.findByText('✓ Using The creature')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Build Hunter creature' })).toBeNull();
    expect(calls).toContain('PUT /api/projects/prj_1/assets/ast_c');
    expect(bodies).toContain(JSON.stringify({ name: 'Hunter creature' }));
  });

  it('renders Markdown and turns missing assets into build buttons', async () => {
    mount({
      ...history,
      turns: [
        {
          ...history.turns[0]!,
          proposals: [],
          reply: 'S1-C1 needs **Kai** first.\n\n- a hoodie',
          steps: [
            {
              tool: 'request_assets',
              label: '1 asset needs building first',
              ok: true,
              needs: [
                {
                  name: 'Kai',
                  kind: 'character',
                  description: 'Teen runner, red hoodie',
                  shots: ['S1-C1'],
                },
              ],
            },
          ],
        },
      ],
    });
    const bold = await screen.findByText('Kai', { selector: 'strong' });
    expect(bold).toBeInTheDocument();
    expect(screen.getByText('Build these first')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Build Kai' });
    expect(link.getAttribute('href')).toContain('/library/build?');
    expect(link.getAttribute('href')).toContain('kind=character');
    // With no Picture refs, the quick actions point at building, not at writing the prompt.
    expect(screen.getByRole('button', { name: 'Find what S1-C1 needs' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Write the prompt for S1-C1' })).toBeNull();
    expect(screen.getByRole('separator', { name: 'Resize the chat' })).toBeInTheDocument();
  });
});

describe('Shot chats', () => {
  const turn = history.turns[0]!;
  const talk = (user: string) => ({ ...history, turns: [{ ...turn, user, proposals: [] }] });

  it('opens the shot’s own chat, switches to Whole film and keeps the draft', async () => {
    mount(talk('About the stalk'), talk('Break it into shots'));
    expect(await screen.findByText('About the stalk')).toBeInTheDocument();
    expect(screen.queryByText('Break it into shots')).toBeNull();
    fireEvent.change(screen.getByLabelText('About S1-C1, The stalk'), {
      target: { value: 'Half a thought' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Whole film' }));
    expect(await screen.findByText('Break it into shots')).toBeInTheDocument();
    expect(screen.queryByText('About the stalk')).toBeNull();
    expect(screen.getByLabelText('About The Countdown')).toHaveValue('');

    fireEvent.click(screen.getByRole('button', { name: 'This shot, S1-C1' }));
    expect(await screen.findByLabelText('About S1-C1, The stalk')).toHaveValue('Half a thought');
  });

  it('opens again on a chat the Director is still answering in', async () => {
    mount({ ...talk('About the stalk'), running: true }, talk('Break it into shots'));
    expect(await screen.findByText('About the stalk')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Whole film' }));
    expect(await screen.findByText('Break it into shots')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'This shot, S1-C1' }));
    expect(await screen.findByText('About the stalk')).toBeInTheDocument();
    expect(screen.queryByText('This screen hit a problem')).toBeNull();
  });

  it('starts fresh after a confirmation, on this chat only', async () => {
    mount(talk('Old talk'));
    fireEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    expect(asked.some((u) => u.includes('/fresh'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Start fresh now' }));
    await waitFor(() => expect(asked).toContain('/api/projects/prj_1/chat/fresh?shot_id=shot_1'));
  });

  it('marks where it started fresh, and has nothing left to clear', async () => {
    mount({ ...talk('Old talk'), fresh_after: 'turn_1' });
    expect(await screen.findByText(/Started fresh/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start fresh' })).toBeNull();
  });

  const withPrompt = {
    ...detail,
    shots: [{ ...shot, prompt_sections: { action: 'Kai runs.' } }],
  } as unknown as typeof detail;

  it('folds away the old messages and the old prompt after starting fresh', async () => {
    mount({ ...talk('Old talk'), fresh_after: 'turn_1' }, undefined, withPrompt);
    fireEvent.click(await screen.findByRole('button', { name: 'Show earlier messages' }));
    expect(screen.getByText('Old talk')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide earlier messages' }));
    expect(screen.queryByText('Old talk')).toBeNull();

    // The prompt is still saved, so it opens from here, and Render never shows without it.
    expect(screen.queryByText('Kai runs.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Render S1-C1' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show saved prompt' }));
    expect(screen.getByText('Kai runs.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render S1-C1' })).toBeInTheDocument();

    // Asking to start fresh again, after more talk, folds it again.
    cleanup();
    const more = { ...turn, turn_id: 'turn_2', user: 'More', proposals: [] };
    const old = talk('Old talk');
    mount({ ...old, turns: [...old.turns, more], fresh_after: 'turn_1' }, undefined, withPrompt);
    expect(await screen.findByText('Kai runs.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start fresh' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start fresh now' }));
    expect(await screen.findByRole('button', { name: 'Show saved prompt' })).toBeInTheDocument();
    expect(screen.queryByText('Kai runs.')).toBeNull();
  });

  it('shows the prompt again once the Director writes one after starting fresh', async () => {
    const wrote = {
      ...proposal,
      kind: 'set_prompt',
      status: 'accepted',
      before: { prompt_sections: { action: 'Kai jogs.' } },
      after: { prompt_sections: { action: 'Kai runs.' }, auto: true },
    };
    const old = talk('Old talk');
    const next = { ...turn, turn_id: 'turn_2', user: 'New talk', proposals: [wrote] };
    mount({ ...old, turns: [...old.turns, next], fresh_after: 'turn_1' }, undefined, withPrompt);
    expect(await screen.findByText('New talk')).toBeInTheDocument();
    expect(screen.queryByText('Old talk')).toBeNull();
    expect(screen.getByRole('region', { name: 'Prompt for S1-C1' })).toHaveTextContent('Kai runs.');
  });

  it('waits while the Director answers in another chat', async () => {
    mount({ ...talk('Hi'), busy_in: 'Whole film' });
    expect(await screen.findByText(/answering in Whole film/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});

describe('Delete a shot', () => {
  const second = { ...shot, id: 'shot_2', code: 'S1-C2', position: 1, title: 'The grab' };

  it('asks first, then deletes it and shows the next one', async () => {
    const calls = mount(history, undefined, { ...detail, shots: [shot, second] });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete S1-C1' }));
    expect(screen.getByText(/get new numbers/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls).not.toContain('DELETE /api/shots/shot_1');

    fireEvent.click(screen.getByRole('button', { name: 'Delete S1-C1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete shot' }));
    expect(await screen.findByRole('heading', { name: 'The grab' })).toBeInTheDocument();
    expect(calls).toContain('DELETE /api/shots/shot_1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves the empty storyboard when the last shot goes', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete S1-C1' }));
    expect(screen.queryByText(/get new numbers/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete shot' }));
    expect(await screen.findByText(/No shots yet/)).toBeInTheDocument();
  });
});

describe('PlaceWarning', () => {
  const place = { asset_id: 'ast_1', version: 1, name: 'Sewer Tunnel' };
  const planned = {
    ...shot,
    refs: [{ ...place, role: 'picture', kind: 'scene', url: '/x' }],
    staging: {
      action_in: 'on the street',
      camera_in: 'in the sewer, looking up',
      camera_sees: 'the grate and the night sky',
      places: [{ ...place, fits: false, why: 'It looks along the tunnel.' }],
    },
  } as unknown as Shot;

  it('warns about a place that does not match', () => {
    render(<PlaceWarning shot={planned} />);
    expect(screen.getByText(/Sewer Tunnel picture doesn’t show/)).toBeTruthy();
  });

  it('drops the warning once the place is off the shot', () => {
    render(<PlaceWarning shot={{ ...planned, refs: [] }} />);
    expect(screen.queryByText(/Sewer Tunnel picture/)).toBeNull();
  });
});
