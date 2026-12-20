import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import {
  ACTIVE_JOB_STATUSES,
  ON_POD_STATUSES,
  type AssetBuild,
  type Conversation,
  type ConversationList,
  type PatchConversationBody,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import {
  assetBuilds,
  assets,
  chatMessages,
  conversationMarks,
  jobs,
  llmDebug,
  projectAssets,
  projects,
  proposals,
  shots,
} from '../db/schema.js';
import { badRequest, conflict, now } from '../lib/http.js';
import { buildBusy, buildDto } from '../llm/builder.js';
import { chatHistory, isRunning } from '../llm/director.js';
import { shotCodes } from './codes.js';

type Mark = typeof conversationMarks.$inferSelect;

export const buildKey = (id: string) => `build:${id}`;
/** The project's one Director chat. */
export const directorKey = (projectId: string) => `director:${projectId}`;

const snippet = (s: string) => {
  // Plain words for a one-line preview: no Markdown marks.
  const t = s
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > 160 ? `${t.slice(0, 157)}…` : t;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Where a build stands and what it needs, from its pictures. */
export function buildState(
  b: AssetBuild,
): Omit<
  Conversation,
  'key' | 'type' | 'kind' | 'title' | 'project_id' | 'build_id' | 'shot_id' | 'turn_id'
> & { started: boolean } {
  const pics = [...b.rounds.flatMap((r) => r.options), ...b.views];
  const making = pics.filter((p) => p.status === 'making').length;
  const waiting = pics.filter((p) => p.status === 'waiting').length;
  const done = pics.filter((p) => p.status === 'ready').length;
  const last = b.rounds.at(-1);
  const pickable = !b.look && !!last && last.options.some((o) => o.status === 'ready');
  const viewsToAccept = b.views.filter((v) => v.status === 'ready' && !v.accepted).length;
  const allViews = b.views.length > 0 && b.views.every((v) => v.accepted);
  const readyToSave = !b.saved_asset_id && allViews;

  let status: Conversation['status'] = 'paused';
  let text = b.rounds.length
    ? 'Nothing running. Say what to change to carry on.'
    : 'Only talk so far.';
  if (b.saved_asset_id) {
    status = 'saved';
    text = 'Saved to the library.';
  } else if (pickable && !making && !waiting) {
    status = 'needs_you';
    text = `Pick one of ${plural(last!.options.filter((o) => o.status === 'ready').length, 'option')}.`;
  } else if (viewsToAccept) {
    status = 'needs_you';
    text = `Accept ${plural(viewsToAccept, 'view')}.`;
  } else if (readyToSave) {
    status = 'needs_you';
    text = b.name.trim()
      ? 'All views accepted. Save it to the library.'
      : 'Give it a name and save it.';
  } else if (making) {
    status = 'making';
    text = `Making ${plural(making + waiting, 'picture')}.`;
  } else if (waiting) {
    status = 'waiting';
    text = pics.find((p) => p.status === 'waiting')?.waiting_for ?? 'Waiting for a pod.';
  }
  const thumbs = (
    b.look?.url ? [b.look.url] : (last?.options ?? []).map((o) => o.url).filter(Boolean)
  ) as string[];
  const lastMsg = b.chat.at(-1);
  return {
    started: b.rounds.length > 0 || b.chat.some((m) => m.you),
    last_text: snippet(lastMsg?.text ?? ''),
    last_at: b.updated_at,
    messages: b.chat.filter((m) => m.you).length,
    status,
    status_text: text,
    pending: making + waiting,
    done,
    thumbs: thumbs.slice(0, 4),
    options: pickable ? last!.options : [],
    views_to_accept: viewsToAccept,
    ready_to_save: readyToSave,
    saved_asset_id: b.saved_asset_id,
    starred: false,
    tags: [],
    archived: false,
    shots: [],
  };
}

function buildConversations(db: Db, projectId: string): Conversation[] {
  const rows = db
    .select()
    .from(assetBuilds)
    .where(or(eq(assetBuilds.projectId, projectId), isNull(assetBuilds.projectId)))
    .all();
  const out: Conversation[] = [];
  for (const r of rows) {
    const b = buildDto(db, r);
    const { started, ...state } = buildState(b);
    // An untouched build is a blank page the Build screen reuses, not a conversation.
    if (!started) continue;
    out.push({
      ...state,
      key: buildKey(b.id),
      type: 'build',
      kind: b.kind,
      title: b.name.trim() || `Unnamed ${b.kind}`,
      project_id: b.project_id,
      build_id: b.id,
      shot_id: null,
      turn_id: null,
    });
  }
  return out;
}

function directorConversations(db: Db, projectId: string): Conversation[] {
  const history = chatHistory(db, projectId);
  if (!history.turns.length) return [];
  const have = new Set(
    db
      .select({ name: assets.name })
      .from(projectAssets)
      .innerJoin(assets, eq(assets.id, projectAssets.assetId))
      .where(eq(projectAssets.projectId, projectId))
      .all()
      .map((a) => a.name.trim().toLowerCase()),
  );
  const shotRows = db
    .select({ id: shots.id, title: shots.title })
    .from(shots)
    .where(eq(shots.projectId, projectId))
    .all();
  const titles = new Map(shotRows.map((s) => [s.id, s.title]));
  const codes = shotCodes(db, [projectId]);
  const jobRows = db
    .select({ shotId: jobs.shotId, status: jobs.status, outputs: jobs.outputs })
    .from(jobs)
    .where(and(eq(jobs.projectId, projectId), isNotNull(jobs.shotId)))
    .all();

  const groups = new Map<string, typeof history.turns>();
  for (const t of history.turns) {
    const id = t.shot_id && titles.has(t.shot_id) ? t.shot_id : '';
    groups.set(id, [...(groups.get(id) ?? []), t]);
  }
  // One chat; the shots it talked about are listed inside it.
  type Shot = Conversation['shots'][number];
  const shotsIn: Shot[] = [];
  for (const [id, turns] of groups) {
    const shotId = id || null;
    const last = turns.at(-1)!;
    const unbuilt = last.steps
      .flatMap((s) => s.needs ?? [])
      .filter((n) => !have.has(n.name.trim().toLowerCase()));
    const proposals = turns.flatMap((t) => t.proposals).filter((p) => p.status === 'pending');
    const mine = shotId ? jobRows.filter((j) => j.shotId === shotId) : [];
    const pending = mine.filter((j) => (ACTIVE_JOB_STATUSES as string[]).includes(j.status)).length;
    const done = mine.filter((j) => j.status === 'succeeded').length;
    let status: Conversation['status'] = 'paused';
    let text = 'Nothing waiting on you.';
    if (proposals.length) {
      status = 'needs_you';
      text = `Decide on ${plural(proposals.length, 'suggested change')}.`;
    } else if (unbuilt.length) {
      status = 'needs_you';
      text = `Build ${unbuilt.map((n) => n.name).join(', ')} first.`;
    } else if (pending) {
      status = 'making';
      text = `${plural(pending, 'take')} rendering or waiting.`;
    }
    shotsIn.push({
      shot_id: shotId,
      title: shotId
        ? `${codes.get(shotId) ? `${codes.get(shotId)} ` : ''}${titles.get(shotId)}`
        : 'General talk',
      turn_id: last.turn_id,
      status,
      status_text: text,
      pending,
      done,
    });
  }
  // Newest talk first.
  const order = new Map(history.turns.map((t, i) => [t.turn_id, i]));
  shotsIn.sort((a, b) => (order.get(b.turn_id) ?? 0) - (order.get(a.turn_id) ?? 0));

  const needs = shotsIn.filter((x) => x.status === 'needs_you');
  const pending = shotsIn.reduce((n, x) => n + x.pending, 0);
  const done = shotsIn.reduce((n, x) => n + x.done, 0);
  let status: Conversation['status'] = 'paused';
  let text = 'Nothing waiting on you.';
  if (needs.length === 1) {
    status = 'needs_you';
    text = needs[0]!.shot_id
      ? `${needs[0]!.title}: ${needs[0]!.status_text}`
      : needs[0]!.status_text;
  } else if (needs.length > 1) {
    status = 'needs_you';
    text = `${needs.length} shots need you.`;
  } else if (history.running) {
    status = 'making';
    text = 'The Director is answering.';
  } else if (pending) {
    status = 'making';
    text = `${plural(pending, 'take')} rendering or waiting.`;
  }
  const last = history.turns.at(-1)!;
  return [
    {
      key: directorKey(projectId),
      type: 'director',
      kind: 'director',
      title: 'Director',
      project_id: projectId,
      build_id: null,
      shot_id: null,
      turn_id: last.turn_id,
      last_text: snippet(last.reply || last.user),
      last_at: last.created_at,
      messages: history.turns.filter((t) => t.user).length,
      status,
      status_text: text,
      pending,
      done,
      thumbs: [],
      options: [],
      views_to_accept: 0,
      ready_to_save: false,
      saved_asset_id: null,
      starred: false,
      tags: [],
      archived: false,
      shots: shotsIn,
    },
  ];
}

/** Every conversation in a project, newest first, with its star, tags and archive. */
export function listConversations(db: Db, projectId: string): ConversationList {
  const all = [...buildConversations(db, projectId), ...directorConversations(db, projectId)];
  const keys = all.map((c) => c.key);
  const marks = new Map<string, Mark>(
    keys.length
      ? db
          .select()
          .from(conversationMarks)
          .where(inArray(conversationMarks.key, keys))
          .all()
          .map((m) => [m.key, m])
      : [],
  );
  for (const c of all) {
    const m = marks.get(c.key);
    if (m) Object.assign(c, { starred: m.starred, tags: m.tags, archived: m.archived });
  }
  all.sort((a, b) => b.last_at.localeCompare(a.last_at));
  const counts = new Map<string, number>();
  for (const c of all) for (const t of c.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return {
    conversations: all,
    tags: [...counts]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => a.tag.localeCompare(b.tag)),
    // Two chats at most: the Director, and the Library with its builds.
    needs_you: new Set(
      all.filter((c) => !c.archived && c.status === 'needs_you').map((c) => c.type),
    ).size,
  };
}

/** The project a conversation key belongs to, checking that what it names exists. */
function projectOf(db: Db, key: string): string | null {
  const [type, a, b] = key.split(':');
  if (type === 'build' && a && b === undefined) {
    const r = db
      .select({ p: assetBuilds.projectId })
      .from(assetBuilds)
      .where(eq(assetBuilds.id, a))
      .get();
    if (r) return r.p;
  }
  if (type === 'director' && a && b === undefined) {
    if (db.select({ id: projects.id }).from(projects).where(eq(projects.id, a)).get()) return a;
  }
  throw badRequest('That conversation does not exist.');
}

export function patchConversation(db: Db, key: string, body: PatchConversationBody) {
  const projectId = projectOf(db, key);
  const cur = db.select().from(conversationMarks).where(eq(conversationMarks.key, key)).get();
  const next = {
    key,
    projectId,
    starred: body.starred ?? cur?.starred ?? false,
    tags: body.tags ? [...new Set(body.tags)] : (cur?.tags ?? []),
    archived: body.archived ?? cur?.archived ?? false,
    updatedAt: now(),
  };
  db.insert(conversationMarks)
    .values(next)
    .onConflictDoUpdate({ target: conversationMarks.key, set: next })
    .run();
  return { key, starred: next.starred, tags: next.tags, archived: next.archived };
}

/**
 * Deletes a conversation for good, not just archived.
 * A build goes with its pictures (the jobs that made them leave the queue and Takes); an asset
 * it already saved stays in the library. The Director chat goes with its suggested changes;
 * shots and their renders stay. Refused while it is answering or a picture is on a pod.
 */
export function deleteConversation(db: Db, key: string) {
  const projectId = projectOf(db, key);
  const [type, id] = key.split(':') as [string, string];
  if (type === 'build') {
    if (buildBusy(id))
      throw conflict({ code: 'BUILD_BUSY', message: 'Still answering. Try again in a moment.' });
    const b = db.select().from(assetBuilds).where(eq(assetBuilds.id, id)).get()!;
    const jobIds = [
      ...new Set([
        ...b.rounds.flatMap((r) => r.job_ids),
        ...(b.look ? [b.look.job_id] : []),
        ...b.views.map((v) => v.job_id),
      ]),
    ];
    const rows = jobIds.length
      ? db
          .select({ id: jobs.id, status: jobs.status })
          .from(jobs)
          .where(inArray(jobs.id, jobIds))
          .all()
      : [];
    const onPod = rows.filter((j) => (ON_POD_STATUSES as string[]).includes(j.status));
    if (onPod.length) {
      throw conflict({
        code: 'BUILD_RENDERING',
        message: `${plural(onPod.length, 'picture')} ${onPod.length === 1 ? 'is' : 'are'} still on a pod. Wait for ${onPod.length === 1 ? 'it' : 'them'} to finish, then delete.`,
        job_ids: onPod.map((j) => j.id),
      });
    }
    db.transaction((tx) => {
      if (jobIds.length) tx.delete(jobs).where(inArray(jobs.id, jobIds)).run();
      tx.delete(llmDebug).where(eq(llmDebug.buildId, id)).run();
      tx.delete(conversationMarks).where(eq(conversationMarks.key, key)).run();
      tx.delete(assetBuilds).where(eq(assetBuilds.id, id)).run();
    });
    return { key, deleted: true, pictures: jobIds.length };
  }
  if (isRunning(projectId!))
    throw conflict({
      code: 'CHAT_BUSY',
      message: 'The Director is still answering. Stop it or wait, then delete.',
    });
  db.transaction((tx) => {
    tx.delete(chatMessages).where(eq(chatMessages.projectId, projectId!)).run();
    tx.delete(proposals).where(eq(proposals.projectId, projectId!)).run();
    tx.delete(llmDebug)
      .where(
        and(
          eq(llmDebug.projectId, projectId!),
          isNull(llmDebug.buildId),
          inArray(llmDebug.purpose, ['director', 'compaction']),
        ),
      )
      .run();
    tx.delete(conversationMarks).where(eq(conversationMarks.key, key)).run();
  });
  return { key, deleted: true, pictures: 0 };
}
