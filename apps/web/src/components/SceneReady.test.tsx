import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectDetail, ShotReady } from '@studio/shared';
import { SceneReady } from './SceneReady';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/render">{children}</a>,
}));

const one = (n: number, state: ShotReady['state'], more: Partial<ShotReady> = {}): ShotReady => ({
  ...{ shot_id: `shot_${n}`, code: `S1-C${n}`, title: `Shot ${n}`, state },
  ...{ suggestions: [], problems: [], warnings: [], ...more },
});

function show(list: ShotReady[]) {
  const did: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      did.push([url, JSON.parse((init.body as string) ?? '{}')]);
      return Response.json({ detail: 'Not in this test' }, { status: 500 });
    }
    return Response.json(list);
  });
  const detail = {
    project: { id: 'prj_1' },
    shots: list.map((s) => ({ id: s.shot_id, revision: 1, status: 'draft' })),
  } as unknown as ProjectDetail;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SceneReady
        detail={detail}
        ids={list.map((s) => s.shot_id)}
        onSend={(text) => did.push(text)}
      />
    </QueryClientProvider>,
  );
  return did;
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('stages only what is ready, and leaves a shot with a take alone', async () => {
  const warnings = [{ code: 'NO_EXACT_WORDS', message: 'Kai has no exact words.' }];
  const did = show([
    one(1, 'ready', { warnings }),
    one(2, 'rendered'),
    one(3, 'ready', { warnings }),
  ]);
  expect(await screen.findByText('2 of 3 ready')).toBeVisible();
  // Said once for both.
  expect(screen.getByText('S1-C1 and S1-C3: Kai has no exact words.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Stage 2 shots' }));
  await waitFor(() =>
    expect(did).toEqual([['/api/projects/prj_1/batch/stage', { shot_ids: ['shot_1', 'shot_3'] }]]),
  );
});

it('says what waits, and goes on with the shots that have no prompt yet', async () => {
  const none = { code: 'NO_PROMPT', message: 'No H3 prompt is written yet.' };
  const did = show([
    one(1, 'accept', { suggestions: ['prop_1'] }),
    one(2, 'fix', { problems: [none] }),
    one(3, 'fix', { problems: [{ code: 'PROMPT_TOO_LONG', message: 'Too long.' }] }),
  ]);
  expect(await screen.findByText('Too long.')).toBeVisible();
  expect(screen.queryByRole('button', { name: /^Stage/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Go on with S1-C2' }));
  expect(did[0]).toMatch(/^Go on with S1-C2:/);
  fireEvent.click(screen.getByRole('button', { name: 'Accept the suggestion for S1-C1' }));
  await waitFor(() => expect(did[1]).toMatchObject([expect.stringContaining('prop_1/accept'), {}]));
});
