import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ShotCard, type ProjectDetail, type Shot } from '@studio/shared';
import { CardsPanel } from './CardsPanel';

const t = '2026-12-27T00:00:00.000Z';
const shot = {
  ...{ id: 'shot_1', project_id: 'prj_1', code: 'S1-C1', position: 0, part: 'Gran' },
  ...{ title: 'The scan', description: '', duration_s: 8, status: 'draft', revision: 3 },
  ...{
    prompt_sections: null,
    refs: [],
    staging: null,
    card: null,
    card_stale: null,
    cut_job_id: null,
    join: null,
  },
  ...{ hold_look: false, style: 'take', created_at: t, updated_at: t },
} as Shot;
const detail = (s: Shot, assets: unknown[], more: Shot[] = []) =>
  ({
    project: { id: 'prj_1' },
    parts: [{ number: 1, title: 'Gran', card: null, looks: [] }],
    shots: [s, ...more],
    assets,
  }) as unknown as ProjectDetail;

const sent: [string, unknown][] = [];
function show(s = shot, reply: unknown = s, assets: unknown[] = [], more: Shot[] = []) {
  sent.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push([`${init?.method} ${url}`, JSON.parse(init!.body as string)]);
      return Response.json(reply);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CardsPanel detail={detail(s, assets, more)} shot={s} />
      <button type="button">Elsewhere</button>
    </QueryClientProvider>,
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('saves a card once, when the focus leaves it', async () => {
  show();
  const job = screen.getByLabelText('Its one job');
  const framing = screen.getByLabelText('Framing');
  fireEvent.change(job, { target: { value: 'She knows' } });
  fireEvent.blur(job, { relatedTarget: framing });
  fireEvent.change(framing, { target: { value: 'Close-up' } });
  expect(sent).toHaveLength(0);
  fireEvent.blur(framing, { relatedTarget: screen.getByText('Elsewhere') });
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual([
    'PATCH /api/shots/shot_1',
    { expected_revision: 3, card: ShotCard.parse({ job: 'She knows', framing: 'Close-up' }) },
  ]);
});

it('saves words typed while a save was running', async () => {
  show();
  const job = screen.getByLabelText('Its one job');
  fireEvent.change(job, { target: { value: 'One' } });
  fireEvent.blur(job);
  fireEvent.change(job, { target: { value: 'Two' } });
  fireEvent.blur(job);
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]![1]).toMatchObject({ card: { job: 'Two' } });
});

it('adds the picture of someone on the card who has none', async () => {
  const kai = { asset_id: 'ast_k', role: 'picture', name: 'Kai', kind: 'character' };
  show(
    {
      ...shot,
      refs: [kai] as Shot['refs'],
      card: ShotCard.parse({ framing: 'Kai by the door, June at the bench' }),
    },
    shot,
    [
      { ...kai, views: [] },
      { asset_id: 'ast_j', kind: 'character', name: 'June Mercer', views: [] },
    ],
  );
  fireEvent.click(screen.getByRole('button', { name: 'Add June Mercer to the pictures' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual([
    'PUT /api/shots/shot_1/materials',
    {
      expected_revision: 3,
      refs: [
        { asset_id: 'ast_k', role: 'picture' },
        { asset_id: 'ast_j', role: 'picture' },
      ],
    },
  ]);
});

it('drafts the cards and lists what the shots leave out', async () => {
  show(shot, { shots: ['S1-C1'], scene: true, left_out: ['"It broke," he says.'] });
  fireEvent.click(screen.getByRole('button', { name: 'Draft cards for S1, Gran' }));
  expect(await screen.findByText('"It broke," he says.')).toBeInTheDocument();
  expect(sent[0]).toEqual([
    'POST /api/projects/prj_1/draft-cards',
    { part: 'Gran', replace: false },
  ]);
});

it('says what one take hands over, and updates one card or all that fell behind', async () => {
  const card = ShotCard.parse({ starts: 'Kai mid-step' });
  const next = {
    ...{ ...shot, id: 'shot_2', code: 'S1-C2', card, card_stale: 'Old.' },
    join: { kind: 'continues', prev_shot_id: 'shot_1', state: 'waiting', note: '' },
  } as Shot;
  const old = 'This card was written before S1-C1 became one take with S1-C2.';
  show(
    { ...shot, card, card_stale: old },
    { shots: ['S1-C1'], scene: false, left_out: [] },
    [],
    [next],
  );
  expect(screen.getByText('S1-C2 starts with: Kai mid-step')).toBeInTheDocument();
  expect(screen.getByText(old)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Update this card to fit S1-C2' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]![1]).toEqual({ part: 'Gran', fit: ['shot_1'] });
  fireEvent.click(await screen.findByRole('button', { name: 'Update S1-C1 and S1-C2 together' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]![1]).toEqual({ part: 'Gran', fit: ['shot_1', 'shot_2'] });
});

it('says nothing of the shots beside a cut', () => {
  const card = ShotCard.parse({ job: 'She knows' });
  show({ ...shot, card }, shot, [], [{ ...shot, id: 'shot_2', code: 'S1-C2', card }]);
  expect(screen.queryByText(/one unbroken take/i)).toBeNull();
  expect(screen.queryByRole('button', { name: /Update/ })).toBeNull();
});

it('asks what someone wears in the scene, and sends the picture that was chosen', async () => {
  const kai = {
    asset_id: 'ast_kai',
    kind: 'character',
    name: 'Kai',
    views: [{ name: 'Dry clothes', url: '/d' }],
  };
  const s = {
    ...shot,
    refs: [{ asset_id: 'ast_kai', role: 'picture', name: 'Kai', kind: 'character' }],
  } as Shot;
  sent.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push([`${init?.method} ${url}`, JSON.parse(init!.body as string)]);
      return Response.json({ detail: 'Offline' }, { status: 503 });
    }),
  );
  const looks = [{ asset_id: 'ast_kai', picture: null, story: 'thrift-store jacket' }];
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CardsPanel
        detail={{ ...detail(s, [kai]), parts: [{ number: 1, title: 'Gran', card: null, looks }] }}
        shot={s}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText(/The story has Kai in “thrift-store jacket”/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Kai'), { target: { value: 'Dry clothes' } });
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual([
    'PUT /api/projects/prj_1/scene-look',
    { part: 'Gran', asset_id: 'ast_kai', picture: 'Dry clothes' },
  ]);
});
