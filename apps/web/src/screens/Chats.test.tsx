import { describe, expect, it } from 'vitest';
import type { AssetBuild, Conversation } from '@studio/shared';
import { groupsOf, matches } from './Chats';
import { chooseBuild, queueOf } from './BuildAsset';

const base: Conversation = {
  key: 'build:b1',
  type: 'build',
  kind: 'character',
  title: 'Kai',
  project_id: 'prj_1',
  build_id: 'b1',
  shot_id: null,
  turn_id: null,
  last_text: 'Pick one.',
  last_at: '2026-12-19T10:00:00Z',
  messages: 2,
  status: 'needs_you',
  status_text: 'Pick one of 4 options.',
  pending: 0,
  done: 4,
  thumbs: [],
  options: [],
  views_to_accept: 0,
  ready_to_save: false,
  saved_asset_id: null,
  starred: false,
  tags: ['hero'],
  archived: false,
};

describe('Chats filters', () => {
  it('hides archived chats unless asked, and filters by status, kind, tag and words', () => {
    expect(matches(base, {})).toBe(true);
    expect(matches({ ...base, archived: true }, {})).toBe(false);
    expect(matches({ ...base, archived: true }, { show: 'archived' })).toBe(true);
    expect(matches(base, { show: 'working' })).toBe(false);
    expect(matches({ ...base, status: 'waiting' }, { show: 'working' })).toBe(true);
    expect(matches(base, { show: 'starred' })).toBe(false);
    expect(matches(base, { kind: 'director' })).toBe(false);
    expect(matches(base, { tag: 'hero' })).toBe(true);
    expect(matches(base, { q: 'PICK' })).toBe(true);
    expect(matches(base, { q: 'nothing' })).toBe(false);
  });
});

describe('Build queue tab', () => {
  it('lists each round and view, newest first, with what is still out', () => {
    const pic = (status: 'ready' | 'making' | 'waiting' | 'failed', id: string) => ({
      job_id: id,
      status,
      url: status === 'ready' ? `/api/files/${id}` : null,
      error: status === 'failed' ? 'No picture came back.' : null,
      waiting_for: status === 'waiting' ? 'No pod is ready.' : null,
    });
    const b = {
      kind: 'character',
      rounds: [
        {
          note: 'First idea',
          prompt: '',
          description: '',
          options: ['a', 'b'].map((i) => pic('ready', i)),
        },
        {
          note: 'Thinner',
          prompt: '',
          description: '',
          options: [pic('ready', 'c'), pic('failed', 'd')],
        },
      ],
      views: [{ ...pic('waiting', 'v'), name: 'Front', accepted: false }],
    } as unknown as AssetBuild;
    const q = queueOf(b);
    expect(q.map((r) => [r.name, r.state, r.round])).toEqual([
      ['Front view', 'Waiting', null],
      ['2 options: Thinner', 'Done', 1],
      ['2 options', 'Done', 0],
    ]);
    expect(q[0]!.sub).toBe('No pod is ready.');
    expect(q[1]!.sub).toBe('1 of 2 came back');
    expect(q.filter((r) => r.pending)).toHaveLength(1);
  });
});

describe('Chats groups', () => {
  it('puts every Director chat in one group and every build in the Library', () => {
    const builds = ['b1', 'b2', 'b3', 'b4'].map((id, i) => ({
      ...base,
      key: `build:${id}`,
      build_id: id,
      last_at: `2026-12-19T10:0${i}:00Z`,
    }));
    const director = {
      ...base,
      key: 'director:prj_1',
      type: 'director' as const,
      kind: 'director' as const,
      last_at: '2026-12-19T09:00:00Z',
    };
    const shot = { ...director, key: 'director:prj_1:shot_1', last_at: '2026-12-19T08:00:00Z' };
    const g = groupsOf([...builds, director, shot]);
    expect(g.map((x) => [x.type, x.items.length])).toEqual([
      ['library', 4],
      ['director', 2],
    ]);
    expect(groupsOf([director]).map((x) => x.type)).toEqual(['director']);
  });
});

describe('Build page, opened with no build in the address', () => {
  const build = (id: string, name: string, kind: string, said: boolean) =>
    ({
      id,
      name,
      kind,
      saved_asset_id: null,
      edit_asset_id: null,
      view_name: null,
      refs: [],
      rounds: [],
      chat: said ? [{ you: true, text: 'hi' }] : [],
    }) as unknown as AssetBuild;

  it('never turns a named build into another asset', () => {
    // Kai's Build button was opened but nothing sent yet.
    const kai = build('b1', 'Kai', 'character', false);
    const pick = chooseBuild([kai], { kind: 'character', name: 'The sewer thing' });
    expect(pick).toEqual({ reuse: undefined });
  });

  it('reopens the build of the same name, and reuses only unnamed blank pages', () => {
    const kai = build('b1', 'Kai', 'character', true);
    const blank = build('b2', '', 'character', false);
    expect(chooseBuild([kai, blank], { kind: 'character', name: 'kai' }).open?.id).toBe('b1');
    expect(chooseBuild([kai, blank], { kind: 'prop', name: 'Bag' }).reuse?.id).toBe('b2');
    expect(chooseBuild([kai, blank], {}).open?.id).toBe('b1');
    expect(chooseBuild([kai, blank], { fresh: true }).reuse?.id).toBe('b2');
  });
});
