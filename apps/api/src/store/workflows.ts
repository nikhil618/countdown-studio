import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import {
  ACTIVE_JOB_STATUSES,
  type CreateWorkflowBody,
  type ProjectWorkflowDefaults,
  type Workflow,
  type WorkflowDefaults,
  type WorkflowDetail,
  type WorkflowFamily,
  WorkflowPurpose,
  purposeKind,
  servesPurpose,
  type Shot,
  CreateWorkflowBody as CreateWorkflowSchema,
} from '@studio/shared';
import { z } from 'zod';
import { analyse, asGraph, type ComfyGraph } from '../comfy/graph.js';
import { Mapping, checkMapping, suggestMapping } from '../comfy/mapping.js';
import type { Db } from '../db/index.js';
import { jobs, projects, workflowDefaults, workflows } from '../db/schema.js';
import { HttpError, badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';

type WfRow = typeof workflows.$inferSelect;

export type LoadedWorkflow = {
  id: string;
  family: string;
  version: number;
  name: string;
  purpose: WorkflowPurpose;
  graph: ComfyGraph;
  mapping: Mapping;
  source: 'builtin' | 'custom';
};

function testedIds(db: Db): Set<string> {
  return new Set(
    db
      .selectDistinct({ id: jobs.workflowId })
      .from(jobs)
      .where(eq(jobs.status, 'succeeded'))
      .all()
      .map((r) => r.id),
  );
}

function toDto(r: WfRow, tested: Set<string>): Workflow {
  const purpose = r.purpose as WorkflowPurpose;
  const graph = r.graph as ComfyGraph;
  const mapping = Mapping.parse(r.mapping);
  return {
    id: r.id,
    family: r.family,
    version: r.version,
    name: r.name,
    purpose,
    kind: purposeKind(purpose),
    source: r.source as Workflow['source'],
    filename: r.filename,
    from_family: r.fromFamily ?? null,
    live: r.live,
    tested: r.source === 'builtin' || tested.has(r.id),
    mapping,
    mapping_problems: checkMapping(mapping, graph, purposeKind(purpose)),
    node_count: Object.keys(graph).length,
    created_at: r.createdAt,
  };
}

function wfRow(db: Db, id: string): WfRow {
  const r = db.select().from(workflows).where(eq(workflows.id, id)).get();
  if (!r) throw notFound('Workflow');
  return r;
}

export function loadWorkflow(db: Db, id: string): LoadedWorkflow {
  const r = wfRow(db, id);
  return {
    id: r.id,
    family: r.family,
    version: r.version,
    name: r.name,
    purpose: r.purpose as WorkflowPurpose,
    graph: r.graph as ComfyGraph,
    mapping: Mapping.parse(r.mapping),
    source: r.source as 'builtin' | 'custom',
  };
}

export function listWorkflowRows(db: Db, opts: { latestOnly?: boolean } = {}): WfRow[] {
  const rows = db.select().from(workflows).orderBy(workflows.family, desc(workflows.version)).all();
  if (!opts.latestOnly) return rows;
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.family) ? false : (seen.add(r.family), true)));
}

export function listWorkflows(
  db: Db,
  opts: { purpose?: WorkflowPurpose; source?: 'builtin' | 'custom' } = {},
): WorkflowFamily[] {
  const rows = listWorkflowRows(db);
  const defaults = db.select().from(workflowDefaults).all();
  const tested = testedIds(db);
  const byFamily = new Map<string, WfRow[]>();
  for (const r of rows) byFamily.set(r.family, [...(byFamily.get(r.family) ?? []), r]);
  const out: WorkflowFamily[] = [];
  for (const [family, versions] of byFamily) {
    const latest = versions[0]!;
    if (opts.purpose && latest.purpose !== opts.purpose) continue;
    if (opts.source && latest.source !== opts.source) continue;
    const ids = new Set(versions.map((v) => v.id));
    out.push({
      family,
      name: latest.name,
      purpose: latest.purpose as WorkflowPurpose,
      source: latest.source as WorkflowFamily['source'],
      from_family: latest.fromFamily ?? null,
      latest: toDto(latest, tested),
      live: toDto(versions.find((v) => v.live) ?? latest, tested),
      versions: versions.map((v) => ({
        id: v.id,
        version: v.version,
        live: v.live,
        tested: v.source === 'builtin' || tested.has(v.id),
        created_at: v.createdAt,
      })),
      default_for: defaults
        .filter((d) => ids.has(d.workflowId))
        .map((d) => ({ scope: d.scope, workflow_id: d.workflowId })),
    });
  }
  return out.sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
}

export function getWorkflow(db: Db, id: string): WorkflowDetail {
  const r = wfRow(db, id);
  return { ...toDto(r, testedIds(db)), analysis: analyse(r.graph as ComfyGraph), graph: r.graph };
}

function parseGraph(value: unknown): ComfyGraph {
  try {
    return asGraph(value);
  } catch (e) {
    throw new HttpError(422, [
      { loc: ['graph'], msg: (e as Error).message, type: 'invalid_workflow' },
    ]);
  }
}

function nextVersion(db: Db, family: string): number {
  const last = db
    .select({ v: workflows.version })
    .from(workflows)
    .where(eq(workflows.family, family))
    .orderBy(desc(workflows.version))
    .get();
  return (last?.v ?? 0) + 1;
}

/** Keeps the previous version's mapping when it still fits the new graph. */
function carryMapping(
  prev: WfRow | undefined,
  graph: ComfyGraph,
  purpose: WorkflowPurpose,
): Mapping {
  if (prev) {
    const m = Mapping.parse(prev.mapping);
    if (checkMapping(m, graph, purposeKind(purpose)).length === 0) return m;
  }
  return suggestMapping(analyse(graph));
}

/** Uploads a custom workflow, or a new version of one. */
export function createWorkflow(db: Db, input: CreateWorkflowBody): WorkflowDetail {
  const b = CreateWorkflowSchema.parse(input);
  const graph = parseGraph(b.graph);
  let family = b.family;
  let prev: WfRow | undefined;
  if (family) {
    prev = db
      .select()
      .from(workflows)
      .where(eq(workflows.family, family))
      .orderBy(desc(workflows.version))
      .get();
    if (!prev) throw notFound('Workflow family');
    if (prev.source === 'builtin') throw builtinReadOnly();
  } else {
    family = newId('wf').replace(/^wf_/, 'custom_');
  }
  const id = newId('wf');
  db.insert(workflows)
    .values({
      id,
      family,
      version: nextVersion(db, family),
      name: b.name,
      purpose: b.purpose,
      source: 'custom',
      filename: b.filename,
      graph,
      mapping: carryMapping(prev, graph, b.purpose),
      fromFamily: prev?.fromFamily ?? null,
      // A new version waits for a test and "Use from now on"; a new workflow is live at once.
      live: !prev,
      createdAt: now(),
    })
    .run();
  return getWorkflow(db, id);
}

const builtinReadOnly = () =>
  conflict({
    code: 'BUILTIN_READ_ONLY',
    message: 'Built-in workflows can’t be changed. Duplicate it to make your own copy.',
  });

/** Mappings are edited in place: they don't change the graph, and jobs keep a copy of their inputs. */
export function setMapping(db: Db, id: string, mapping: unknown): WorkflowDetail {
  const r = wfRow(db, id);
  if (r.source === 'builtin') throw builtinReadOnly();
  const m = Mapping.safeParse(mapping);
  if (!m.success) {
    throw new HttpError(
      422,
      m.error.issues.map((i) => ({ loc: i.path, msg: i.message, type: i.code })),
    );
  }
  db.update(workflows).set({ mapping: m.data }).where(eq(workflows.id, id)).run();
  return getWorkflow(db, id);
}

export function duplicateWorkflow(db: Db, id: string, name?: string): WorkflowDetail {
  const r = wfRow(db, id);
  const nid = newId('wf');
  db.insert(workflows)
    .values({
      id: nid,
      family: nid.replace(/^wf_/, 'custom_'),
      version: 1,
      name: name ?? `${r.name} copy`,
      purpose: r.purpose,
      source: 'custom',
      filename: r.filename,
      graph: r.graph,
      mapping: r.mapping,
      fromFamily: r.family,
      live: true,
      createdAt: now(),
    })
    .run();
  return getWorkflow(db, nid);
}

export function deleteWorkflowFamily(db: Db, id: string) {
  const r = wfRow(db, id);
  if (r.source === 'builtin') throw builtinReadOnly();
  const ids = db
    .select({ id: workflows.id })
    .from(workflows)
    .where(eq(workflows.family, r.family))
    .all()
    .map((x) => x.id);
  if (db.select().from(workflowDefaults).where(inArray(workflowDefaults.workflowId, ids)).get()) {
    throw conflict({ code: 'WORKFLOW_IS_DEFAULT', message: 'Pick another default first.' });
  }
  if (db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.workflowId, ids)).get()) {
    throw conflict({
      code: 'WORKFLOW_IN_USE',
      message: 'Renders were made with this workflow, so it is kept for their history.',
    });
  }
  db.delete(workflows).where(eq(workflows.family, r.family)).run();
}

/** Makes this version the one its workflow uses from now on, including where it is a default. */
export function useVersion(db: Db, id: string): WorkflowDetail {
  const r = wfRow(db, id);
  db.transaction((tx) => {
    const ids = tx
      .select({ id: workflows.id })
      .from(workflows)
      .where(eq(workflows.family, r.family))
      .all()
      .map((x) => x.id);
    tx.update(workflows).set({ live: false }).where(eq(workflows.family, r.family)).run();
    tx.update(workflows).set({ live: true }).where(eq(workflows.id, id)).run();
    tx.update(workflowDefaults)
      .set({ workflowId: id })
      .where(inArray(workflowDefaults.workflowId, ids))
      .run();
  });
  return getWorkflow(db, id);
}

// ---------- Defaults ----------

const PURPOSES = WorkflowPurpose.options;

function defaultsFor(db: Db, scope: string): WorkflowDefaults {
  const rows = db.select().from(workflowDefaults).where(eq(workflowDefaults.scope, scope)).all();
  return Object.fromEntries(
    PURPOSES.map((p) => [p, rows.find((r) => r.purpose === p)?.workflowId ?? null]),
  ) as WorkflowDefaults;
}

export const globalDefaults = (db: Db) => defaultsFor(db, 'global');

export function projectDefaults(db: Db, projectId: string): ProjectWorkflowDefaults {
  if (!db.select().from(projects).where(eq(projects.id, projectId)).get())
    throw notFound('Project');
  const project = defaultsFor(db, projectId);
  const global = globalDefaults(db);
  const effective = Object.fromEntries(
    PURPOSES.map((p) => [p, project[p] ?? global[p]]),
  ) as WorkflowDefaults;
  return { project, effective };
}

/** The workflow a shot renders with, by its style. Undefined when none is chosen. */
export function shotWorkflowId(db: Db, shot: Pick<Shot, 'project_id' | 'style'>) {
  const { effective } = projectDefaults(db, shot.project_id);
  return effective[shot.style === 'action' ? 'shot_action' : 'shot_video'] ?? undefined;
}

export function setDefault(
  db: Db,
  scope: string,
  purpose: WorkflowPurpose,
  workflowId: string | null,
) {
  if (workflowId === null) {
    db.delete(workflowDefaults)
      .where(and(eq(workflowDefaults.scope, scope), eq(workflowDefaults.purpose, purpose)))
      .run();
    return;
  }
  const w = wfRow(db, workflowId);
  if (!servesPurpose(w.purpose, purpose)) {
    throw badRequest({
      code: 'PURPOSE_MISMATCH',
      message: `That workflow is for ${w.purpose}, not ${purpose}.`,
    });
  }
  db.insert(workflowDefaults)
    .values({ scope, purpose, workflowId })
    .onConflictDoUpdate({
      target: [workflowDefaults.scope, workflowDefaults.purpose],
      set: { workflowId },
    })
    .run();
}

/**
 * Workflows something still needs: the defaults (global, and of projects not archived), and those of
 * unfinished jobs, which include the views an open build has on hold.
 */
export function workflowsInUse(db: Db): Set<string> {
  const scopes = new Set([
    'global',
    ...db
      .select({ id: projects.id })
      .from(projects)
      .where(isNull(projects.archivedAt))
      .all()
      .map((p) => p.id),
  ]);
  const defaults = db.select().from(workflowDefaults).all();
  const waiting = db
    .selectDistinct({ id: jobs.workflowId })
    .from(jobs)
    .where(inArray(jobs.status, ['staged', 'held', ...ACTIVE_JOB_STATUSES]))
    .all();
  return new Set([
    ...defaults.filter((d) => scopes.has(d.scope)).map((d) => d.workflowId),
    ...waiting.map((j) => j.id),
  ]);
}

/** Which of these checked workflows are in use. */
export function usedAmong(db: Db, checked: string[]): Set<string> {
  const used = workflowsInUse(db);
  const has = new Set(checked);
  const familyOf = new Map(
    db
      .select({ id: workflows.id, family: workflows.family })
      .from(workflows)
      .all()
      .map((w) => [w.id, w.family]),
  );
  // One in use that this pod wasn't checked for yet, as after a studio update: the check of its
  // other version is the best there is to go on.
  const unchecked = new Set([...used].filter((id) => !has.has(id)).map((id) => familyOf.get(id)));
  return new Set(checked.filter((id) => used.has(id) || unchecked.has(familyOf.get(id))));
}

// ---------- Built-ins ----------

const BuiltinFile = z.object({
  name: z.string().min(1),
  purpose: WorkflowPurpose,
  /** File names, without .json, of older built-ins this one takes over from as a default. */
  replaces: z.union([z.string(), z.array(z.string())]).optional(),
  mapping: z.unknown().optional(),
  graph: z.unknown(),
});

/**
 * Loads `workflows/builtin/*.json` into the store. A file whose graph or mapping changed
 * becomes a new version, so jobs made with older versions keep pointing at what they used.
 * The first built-in for a purpose becomes the global default when none is set. The first time a
 * built-in with `replaces` is loaded, defaults on the one it names move to it; that happens once,
 * so choosing the older one again in Settings sticks. A built-in
 * whose file is gone stops being a default anywhere: its place goes to a current built-in for
 * the same purpose (see `retireGoneBuiltins`).
 */
export function syncBuiltins(db: Db, dir: string, log: (msg: string) => void = () => {}) {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  for (const file of files) {
    const family = `builtin:${path.basename(file, '.json')}`;
    let parsed: z.infer<typeof BuiltinFile>;
    let graph: ComfyGraph;
    try {
      parsed = BuiltinFile.parse(JSON.parse(readFileSync(path.join(dir, file), 'utf8')));
      graph = asGraph(parsed.graph);
    } catch (e) {
      log(`Skipped built-in workflow ${file}: ${(e as Error).message}`);
      continue;
    }
    const mapping = parsed.mapping ? Mapping.parse(parsed.mapping) : suggestMapping(analyse(graph));
    const prev = db
      .select()
      .from(workflows)
      .where(eq(workflows.family, family))
      .orderBy(desc(workflows.version))
      .get();
    const same =
      prev &&
      JSON.stringify(prev.graph) === JSON.stringify(graph) &&
      JSON.stringify(prev.mapping) === JSON.stringify(mapping) &&
      prev.name === parsed.name &&
      prev.purpose === parsed.purpose;
    if (same) continue;
    const id = newId('wf');
    db.insert(workflows)
      .values({
        id,
        family,
        version: nextVersion(db, family),
        name: parsed.name,
        purpose: parsed.purpose,
        source: 'builtin',
        filename: file,
        graph,
        mapping,
        createdAt: now(),
      })
      .run();
    // Built-ins update with the studio: the new release is used from now on.
    useVersion(db, id);
    if (!prev)
      for (const old of [parsed.replaces ?? []].flat())
        takeOverDefaults(db, `builtin:${old}`, parsed.purpose, id, parsed.name, log);
    if (!globalDefaults(db)[parsed.purpose]) setDefault(db, 'global', parsed.purpose, id);
  }
  retireGoneBuiltins(db, new Set(files.map((f) => `builtin:${path.basename(f, '.json')}`)), log);
}

/** Moves every default (global or a project's) from a built-in family to its new replacement. */
function takeOverDefaults(
  db: Db,
  oldFamily: string,
  purpose: WorkflowPurpose,
  id: string,
  name: string,
  log: (msg: string) => void,
) {
  const old = new Set(
    db
      .select({ id: workflows.id })
      .from(workflows)
      .where(eq(workflows.family, oldFamily))
      .all()
      .map((w) => w.id),
  );
  for (const d of db.select().from(workflowDefaults).all()) {
    if (d.purpose !== purpose || !old.has(d.workflowId)) continue;
    setDefault(db, d.scope, purpose, id);
    log(`Default ${purpose} workflow (${d.scope}) is now ${name}.`);
  }
}

/**
 * A built-in whose file was removed from the studio is out of date, but it may still be a
 * default (an early "Scene look (Qwen-Image-Edit 2511)" stayed the scene default and made
 * game-like places). Each default on it moves to the live version of the first current
 * built-in for that purpose. The old workflow stays, so past jobs keep their history.
 */
function retireGoneBuiltins(db: Db, present: Set<string>, log: (msg: string) => void) {
  const all = db
    .select({
      id: workflows.id,
      family: workflows.family,
      purpose: workflows.purpose,
      name: workflows.name,
      live: workflows.live,
    })
    .from(workflows)
    .where(eq(workflows.source, 'builtin'))
    .all();
  const gone = new Map(all.filter((w) => !present.has(w.family)).map((w) => [w.id, w]));
  if (!gone.size) return;
  const replacement = (purpose: string) =>
    all
      .filter((w) => w.purpose === purpose && w.live && present.has(w.family))
      .sort((x, y) => x.family.localeCompare(y.family))[0];
  for (const d of db.select().from(workflowDefaults).all()) {
    const old = gone.get(d.workflowId);
    if (!old) continue;
    const next = replacement(d.purpose);
    if (!next) continue;
    db.update(workflowDefaults)
      .set({ workflowId: next.id })
      .where(and(eq(workflowDefaults.scope, d.scope), eq(workflowDefaults.purpose, d.purpose)))
      .run();
    log(
      `Default ${d.purpose} workflow (${d.scope}): ${old.name} is no longer shipped; now ${next.name}.`,
    );
  }
}
