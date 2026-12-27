import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ShotCard, type ProjectDetail, type Shot } from '@studio/shared';
import { CardsPanel } from './CardsPanel';

const t = '2026-12-27T00:00:00.000Z';
const shot = {
  ...{ id: 'shot_1', project_id: 'prj_1', code: 'S1-C1', position: 0, part: 'Gran' },
  ...{ title: 'The scan', description: '', duration_s: 8, status: 'draft', revision: 3 },
  ...{ prompt_sections: null, refs: [], staging: null, card: null, cut_job_id: null, join: null },
  ...{ hold_look: false, created_at: t, updated_at: t },
} as Shot;
const detail = (s: Shot, assets: unknown[]) =>
  ({
    project: { id: 'prj_1' },
    parts: [{ number: 1, title: 'Gran', card: null }],
    shots: [s],
    assets,
  }) as unknown as ProjectDetail;

const sent: [string, unknown][] = [];
function show(s = shot, reply: unknown = s, assets: unknown[] = []) {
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
      <CardsPanel detail={detail(s, assets)} shot={s} />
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
    [kai, { asset_id: 'ast_j', kind: 'character', name: 'June Mercer' }],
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
