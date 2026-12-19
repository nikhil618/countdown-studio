import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import type { QueueGroup, WorkflowCheck } from '@studio/shared';
import { modelFiles, type ComfyGraph } from '../comfy/graph.js';
import type { Db } from '../db/index.js';
import { jobs, pods, workflows } from '../db/schema.js';
import { podFitsWorkflow } from './pods.js';

/** The group a workflow's jobs belong to: the model files it loads. */
export function groupKeys(db: Db, workflowIds: string[]): Map<string, string> {
  const ids = [...new Set(workflowIds)];
  const rows = ids.length
    ? db
        .select({ id: workflows.id, graph: workflows.graph })
        .from(workflows)
        .where(inArray(workflows.id, ids))
        .all()
    : [];
  return new Map(rows.map((r) => [r.id, modelFiles(r.graph as ComfyGraph).join('\n')]));
}

/**
 * Orders waiting jobs so each group of jobs that need the same models runs together: the group
 * last handed to a pod first (so it finishes before the pod switches models), then groups in
 * the order their oldest job came in, and jobs within a group oldest first.
 */
export function inGroups<T extends { workflowId: string; createdAt: string }>(
  db: Db,
  waiting: T[],
  prefer?: string,
): { jobs: T[]; key: Map<string, string> } {
  const key = groupKeys(
    db,
    waiting.map((j) => j.workflowId),
  );
  const first = new Map<string, string>();
  for (const j of waiting) {
    const k = key.get(j.workflowId) ?? '';
    const t = first.get(k);
    if (t === undefined || j.createdAt < t) first.set(k, j.createdAt);
  }
  const rank = (k: string) => (prefer !== undefined && k === prefer ? '' : first.get(k)!);
  const jobs = [...waiting].sort((a, b) => {
    const ka = key.get(a.workflowId) ?? '';
    const kb = key.get(b.workflowId) ?? '';
    return (
      rank(ka).localeCompare(rank(kb)) ||
      ka.localeCompare(kb) ||
      a.createdAt.localeCompare(b.createdAt)
    );
  });
  return { jobs, key };
}

/** What a pod has in VRAM, as far as the studio can tell. */
export type PodLoad = {
  /** Model groups of jobs the pod is rendering now (uploading or running). */
  busy: Set<string>;
  /** Model group of the job the pod took last: most likely still loaded. */
  last?: string;
};

/** Each pod's load: the model groups it is using now and the one it used last. */
export function podLoads(db: Db, podIds: string[]): Map<string, PodLoad> {
  const out = new Map<string, PodLoad>();
  if (podIds.length === 0) return out;
  const active = db
    .select({ podId: jobs.podId, workflowId: jobs.workflowId })
    .from(jobs)
    .where(and(inArray(jobs.podId, podIds), inArray(jobs.status, ['uploading', 'running'])))
    .all();
  const lastRows = podIds.flatMap((id) =>
    db
      .select({ podId: jobs.podId, workflowId: jobs.workflowId })
      .from(jobs)
      .where(and(eq(jobs.podId, id), isNotNull(jobs.startedAt)))
      .orderBy(desc(jobs.startedAt))
      .limit(1)
      .all(),
  );
  const key = groupKeys(
    db,
    [...active, ...lastRows].map((r) => r.workflowId),
  );
  for (const id of podIds) out.set(id, { busy: new Set() });
  for (const r of active) out.get(r.podId!)!.busy.add(key.get(r.workflowId) ?? '');
  for (const r of lastRows) out.get(r.podId!)!.last = key.get(r.workflowId);
  return out;
}

/**
 * Pods a job of model group `group` may go to, best first, so models stay loaded:
 * - a pod rendering another group takes nothing new until those jobs finish (no swapping);
 * - pods already on this group come first (busy with it, or used it last);
 * - an idle pod moves to another group only when no waiting job it could take needs the group
 *   it has.
 */
export function podsForGroup<P extends { id: string }>(
  candidates: P[],
  loads: Map<string, PodLoad>,
  group: string,
  /** Whether a waiting job of that group could still go to that pod. */
  wanted: (pod: P, group: string) => boolean,
): P[] {
  const on = (p: P) => {
    const l = loads.get(p.id);
    return l ? l.busy.has(group) || (l.busy.size === 0 && l.last === group) : false;
  };
  const free = (p: P) => {
    const l = loads.get(p.id);
    if (!l) return true;
    if (l.busy.size > 0) return l.busy.has(group);
    return l.last === undefined || l.last === group || !wanted(p, l.last);
  };
  const ok = candidates.filter(free);
  return [...ok.filter(on), ...ok.filter((p) => !on(p))];
}

/** Jobs not yet on a pod, grouped by the models they need, with which pods can take them. */
export function queueGroups(db: Db): QueueGroup[] {
  const waiting = db
    .select({
      id: jobs.id,
      status: jobs.status,
      workflowId: jobs.workflowId,
      createdAt: jobs.createdAt,
    })
    .from(jobs)
    .where(inArray(jobs.status, ['staged', 'queued']))
    .all();
  if (waiting.length === 0) return [];
  const wfIds = [...new Set(waiting.map((j) => j.workflowId))];
  const wfs = db.select().from(workflows).where(inArray(workflows.id, wfIds)).all();
  const allPods = db.select().from(pods).all();
  const groups = new Map<string, { models: string[]; jobs: typeof waiting; wfs: typeof wfs }>();
  for (const w of wfs) {
    const models = modelFiles(w.graph as ComfyGraph);
    const k = models.join('\n');
    const g = groups.get(k) ?? { models, jobs: [], wfs: [] };
    g.wfs.push(w);
    g.jobs.push(...waiting.filter((j) => j.workflowId === w.id));
    groups.set(k, g);
  }
  return [...groups.values()]
    .map((g) => ({
      models: g.models,
      workflows: g.wfs.map((w) => ({ id: w.id, name: w.name, version: w.version })),
      queued: g.jobs.filter((j) => j.status === 'queued').length,
      staged: g.jobs.filter((j) => j.status === 'staged').length,
      oldest_at: g.jobs.map((j) => j.createdAt).sort()[0]!,
      pods: allPods.map((p) => {
        const fits = g.wfs.map((w) => podFitsWorkflow(p, w.id));
        const checks = ((p.checks as WorkflowCheck[] | null) ?? []).filter((c) =>
          g.wfs.some((w) => w.id === c.workflow_id),
        );
        const missing = [
          ...new Set(checks.flatMap((c) => [...c.missing_nodes, ...c.missing_models])),
        ].sort();
        return {
          id: p.id,
          name: p.name,
          state: p.state as QueueGroup['pods'][number]['state'],
          fits: fits.some((f) => f === false) ? false : fits.every((f) => f === true) ? true : null,
          missing,
        };
      }),
    }))
    .sort((a, b) => a.oldest_at.localeCompare(b.oldest_at));
}
