import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Asset, AssetDetail } from '@studio/shared';
import { CharacterVoice, suggestVoice } from './CharacterVoice';
import { EditAssetDialog, Versions } from './EditAsset';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const t = '2026-12-27T00:00:00Z';
const sha = (c: string) => c.repeat(64);
const pic = (name: string, c: string) => ({ name, sha256: sha(c), url: `/api/files/${sha(c)}` });
const version = (n: number, more: object = {}) => ({
  version: n,
  filename: 'june.png',
  mime: 'image/png',
  bytes: 1,
  created_at: t,
  ...pic('', 'a'),
  exact_words: 'June, a nurse',
  views: [pic('Turnaround', 'b'), pic('Full sheet', 'c')],
  ...more,
});
const june = AssetDetail.parse({
  id: 'ast_june',
  kind: 'character',
  name: 'June Mercer',
  notes: '',
  exact_words: 'June, a nurse',
  current_version: 1,
  latest: version(1),
  versions: [version(1)],
  created_at: t,
  updated_at: t,
  projects: [
    { project_id: 'prj_1', version: 1 },
    { project_id: 'prj_2', version: 1 },
  ],
  used_by: [],
});
const voice = (id: string, name: string) =>
  Asset.parse({
    ...june,
    id,
    kind: 'voice',
    name,
    latest: version(1, { views: [], url: `/${id}.wav` }),
    projects: [],
  });

type Call = { path: string; method: string; body: unknown };
function serve(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]!;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path, method: init?.method ?? 'GET', body });
      return path in routes
        ? Response.json(routes[path])
        : Response.json({ detail: 'Not found' }, { status: 404 });
    }),
  );
  return calls;
}
const show = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );
const project = (id: string, name: string) => ({
  id,
  name,
  story: '',
  direction: '',
  frame_shape: '16:9',
  revision: 1,
  created_at: t,
  updated_at: t,
  counts: { shots: 0, rendered: 0 },
});
const EDIT = '/api/library/character/ast_june/edit';

describe('editing pictures', () => {
  it('keeps only the full sheet, in the projects left ticked', async () => {
    const calls = serve({
      '/api/projects': [project('prj_1', 'Episode 1'), project('prj_2', 'Episode 2')],
      '/api/library/check-words': {
        differences: [{ picture: 'a neck scarf', words: '' }],
        suggestion: 'June, a nurse in a neck scarf',
      },
      [EDIT]: june,
    });
    const onSaved = vi.fn();
    show(<EditAssetDialog a={june} onClose={() => {}} onSaved={onSaved} />);
    expect(screen.getByRole('button', { name: 'Save the words' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep only the full sheet' }));
    fireEvent.click(await screen.findByLabelText('Episode 2'));
    fireEvent.click(screen.getByRole('button', { name: 'Save as version 2' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls.find((c) => c.path === EDIT)!.body).toEqual({
      base_version: 1,
      pictures: [{ name: 'Full sheet', sha256: sha('c') }],
      exact_words: 'June, a nurse',
      project_ids: ['prj_1'],
    });
    // The full sheet is the picture the words were already held against.
    expect(calls.some((c) => c.path.endsWith('check-words'))).toBe(false);
  });

  it('checks the words when the full sheet is replaced, and changes them only when told', async () => {
    const calls = serve({
      '/api/projects': [],
      '/api/library/pictures': { sha256: sha('d'), filename: 'new.png', url: '/new' },
      '/api/library/check-words': {
        differences: [{ picture: 'a neck scarf', words: '' }],
        suggestion: 'June, a nurse in a neck scarf',
      },
      [EDIT]: june,
    });
    show(<EditAssetDialog a={june} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.change(screen.getByLabelText('Replace Full sheet'), {
      target: { files: [new File(['x'], 'new.png', { type: 'image/png' })] },
    });
    const use = await screen.findByRole('button', { name: 'Use these words' });
    expect(calls.filter((c) => c.path.endsWith('check-words'))).toMatchObject([
      { body: { sha256: sha('d'), words: 'June, a nurse' } },
    ]);
    const words = screen.getByLabelText('Exact words used in every prompt');
    expect(words).toHaveValue('June, a nurse');
    fireEvent.click(use);
    expect(words).toHaveValue('June, a nurse in a neck scarf');
    fireEvent.click(screen.getByRole('button', { name: 'Save as version 2' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path === EDIT)?.body).toMatchObject({
        pictures: [{ name: 'Look' }, { name: 'Turnaround' }, { sha256: sha('d') }],
        exact_words: 'June, a nurse in a neck scarf',
      }),
    );
  });

  it('checks words changed by hand on save, and drops the save when the dialog closes', async () => {
    const calls = serve({
      '/api/projects': [],
      '/api/library/check-words': {
        differences: [{ picture: 'a neck scarf', words: '' }],
        suggestion: 'June, a doctor in a neck scarf',
      },
      [EDIT]: june,
    });
    const edits = () => calls.filter((c) => c.path === EDIT);
    const { unmount } = show(<EditAssetDialog a={june} onClose={() => {}} onSaved={() => {}} />);
    const type = () =>
      fireEvent.change(screen.getByLabelText('Exact words used in every prompt'), {
        target: { value: 'June, a doctor' },
      });
    type();
    fireEvent.click(screen.getByRole('button', { name: 'Save the words' }));
    expect(screen.getByRole('button', { name: 'Checking the words…' })).toBeDisabled();
    unmount();
    await new Promise((r) => setTimeout(r, 20));
    expect(edits()).toEqual([]);

    show(<EditAssetDialog a={june} onClose={() => {}} onSaved={() => {}} />);
    type();
    fireEvent.click(screen.getByRole('button', { name: 'Save the words' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use these words and save' }));
    await waitFor(() =>
      expect(edits()).toMatchObject([{ body: { exact_words: 'June, a doctor in a neck scarf' } }]),
    );
  });

  it('will not save two pictures under one name', () => {
    serve({ '/api/projects': [] });
    show(<EditAssetDialog a={june} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.change(screen.getByLabelText('Name of Turnaround'), {
      target: { value: 'full sheet' },
    });
    expect(screen.getByText('Give each picture its own name.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Save/ })).toBeDisabled();
  });

  it('goes back to an older version', async () => {
    const calls = serve({
      '/api/projects': [],
      '/api/library/character/ast_june/current': june,
    });
    const onChanged = vi.fn();
    const a = AssetDetail.parse({
      ...june,
      current_version: 2,
      versions: [version(1), version(2)],
    });
    show(<Versions a={a} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use version 1', hidden: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Go back to version 1', hidden: true }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls.find((c) => c.path.endsWith('/current'))!.body).toEqual({
      version: 1,
      project_ids: ['prj_1', 'prj_2'],
    });
  });
});

describe('a character’s voice', () => {
  const voices = [
    voice('v_june', 'VOICE_june'),
    voice('v_kai', 'VOICE_kai'),
    voice('v_child', 'VOICE_kai_child'),
    voice('v_num', 'VOICE_03'),
  ];
  const guess = (name: string, taken: string[] = []) =>
    suggestVoice(name, voices, new Set(taken))?.id;

  it('suggests the voice whose whole name fits', () => {
    expect(guess('June Mercer')).toBe('v_june');
    expect(guess('Kai Mercer')).toBe('v_kai');
    expect(guess('Kai Mercer as a child')).toBe('v_child');
    expect(guess('Kai Mercer', ['v_kai'])).toBeUndefined();
    expect(guess('Voice of the System')).toBeUndefined();
  });

  it('plays the suggestion and links it only when saved', async () => {
    const calls = serve({
      '/api/library': [june, ...voices],
      '/api/library/character/ast_june': june,
    });
    const onChanged = vi.fn();
    show(<CharacterVoice a={june} onChanged={onChanged} />);
    const box = screen.getByRole('region', { name: 'Voice' });
    expect(await within(box).findByLabelText('VOICE_june')).toHaveAttribute('src', '/v_june.wav');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    fireEvent.click(within(box).getByRole('button', { name: 'Save as June’s voice' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ voice_id: 'v_june' });
  });
});
