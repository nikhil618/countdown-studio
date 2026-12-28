import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ShotCard, type ProjectDetail, type Shot } from '@studio/shared';
import { ShotFixes } from './ShotFixes';

const t = '2026-12-27T00:00:00.000Z';
const ref = (id: string, name: string, kind: string) => ({
  ...{ asset_id: id, name, kind, role: 'picture', version: 1, url: '/x' },
});
const kai = ref('ast_k', 'Kai', 'character');
const june = ref('ast_j', 'June', 'character');
const grate = ref('ast_g', 'Street Grate From Below', 'scene');
const shot = {
  ...{ id: 'shot_3', project_id: 'prj_1', code: 'S1-C3', part: 'The Grate', revision: 3 },
  ...{ prompt_sections: { action: 'The claw reaches up.' }, refs: [kai, grate] },
  ...{ position: 2, title: 'What took it', description: '', duration_s: 5, status: 'draft' },
  ...{ staging: null, card: null, card_stale: null, cut_job_id: null, hold_look: false },
  ...{ join: { prev_shot_id: 'shot_2', kind: 'continues', note: '', state: 'ready' } },
  ...{ created_at: t, updated_at: t },
} as unknown as Shot;

const OLD = { code: 'JOIN_PROMPT', message: 'Written before S1-C3 joined S1-C2.' };
const PLACE = { code: 'JOIN_PLACE', message: 'The picture can pull the camera.' };

function show(
  found: { problems?: unknown[]; warnings?: unknown[] },
  s: Shot = shot,
  save = () => Response.json({ ...s, join: null }),
) {
  const did: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      did.push([`${init.method} ${url}`, JSON.parse(init.body as string)]);
      return save();
    }
    return Response.json({
      ...{ shot_id: s.id, code: s.code, ok: false, problems: [], warnings: [] },
      ...found,
    });
  });
  const detail = { shots: [s], assets: [kai, june, grate] } as unknown as ProjectDetail;
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <ShotFixes detail={detail} shot={s} onSend={(text) => did.push(text)} />
    </QueryClientProvider>,
  );
  return { did, view };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('takes the place off, then asks for the prompt again', async () => {
  const { did } = show({ problems: [OLD], warnings: [PLACE] });
  fireEvent.click(
    await screen.findByRole('button', {
      name: 'Take Street Grate From Below off and write the prompt again',
    }),
  );
  await waitFor(() => expect(did).toHaveLength(2));
  expect(did[0]).toEqual([
    'PUT /api/shots/shot_3/materials',
    { expected_revision: 3, refs: [{ asset_id: 'ast_k', role: 'picture' }] },
  ]);
  expect(did[1]).toMatch(/^Write a new prompt for S1-C3 .* Keep its pictures as they are\.$/);
});

it('can keep the picture, and asks for nothing when the pictures did not save', async () => {
  const failed = () => Response.json({ detail: 'It changed meanwhile.' }, { status: 409 });
  const { did } = show({ problems: [OLD], warnings: [PLACE] }, shot, failed);
  fireEvent.click(await screen.findByRole('button', { name: /^Take Street Grate/ }));
  expect(await screen.findByText(/It changed meanwhile/)).toBeVisible();
  expect(did).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Keep the picture and write it again' }));
  expect(did[1]).toMatch(/^Write a new prompt for S1-C3/);
});

it('adds someone the card shows who has no picture', async () => {
  const card = ShotCard.parse({ framing: 'June at the bench' });
  const { did } = show({ warnings: [{ code: 'CAST_MISSING', message: 'No picture of June.' }] }, {
    ...shot,
    card,
    refs: [kai],
    join: null,
  } as unknown as Shot);
  fireEvent.click(
    await screen.findByRole('button', { name: 'Add June and write the prompt again' }),
  );
  await waitFor(() => expect(did).toHaveLength(2));
  expect(did[0]).toMatchObject([
    'PUT /api/shots/shot_3/materials',
    { refs: [{ asset_id: 'ast_k' }, { asset_id: 'ast_j', role: 'picture' }] },
  ]);
});

it('stays away for what no press can fix, and after Not now', async () => {
  const pod = { code: 'NO_POD', message: 'No pod is working.' };
  const small = { code: 'DESCRIPTION_LENGTH', message: 'It is long.' };
  const none = show({ warnings: [pod, small] }).view;
  await new Promise((r) => setTimeout(r, 50));
  expect(none.container).toBeEmptyDOMElement();
  cleanup();

  const other = { ...shot, id: 'shot_9' } as Shot;
  show({ problems: [OLD] }, other);
  fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
  expect(screen.queryByRole('region')).toBeNull();
  cleanup();
  // Something new brings it back.
  show({ problems: [OLD], warnings: [PLACE] }, other);
  expect(await screen.findByRole('region', { name: 'Fixes for S1-C3' })).toBeVisible();
});

it('updates the card before it asks for the prompt', async () => {
  const { did } = show(
    { warnings: [{ code: 'CARD_JOIN', message: 'The card was written before the join.' }] },
    shot,
    () => Response.json({ shots: ['S1-C3'], scene: false, left_out: [] }),
  );
  fireEvent.click(
    await screen.findByRole('button', { name: 'Update the card and write the prompt again' }),
  );
  await waitFor(() => expect(did).toHaveLength(2));
  expect(did[0]).toEqual([
    'POST /api/projects/prj_1/draft-cards',
    { part: 'The Grate', fit: ['shot_3'] },
  ]);
  expect(did[1]).toContain('Write a new prompt for S1-C3 from scratch');
});
