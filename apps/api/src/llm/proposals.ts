import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  joinPromptSections,
  samePrompt,
  type AcceptProposalBody,
  type Proposal,
  type ProposalKind,
  type Shot,
} from '@studio/shared';
import type { Db } from '../db/index.js';
import { proposals } from '../db/schema.js';
import { badRequest, conflict, notFound, now } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { getShot, patchShot, setMaterials, shotDtos } from '../store/shots.js';

export type NewProposal = {
  projectId: string;
  shotId: string;
  turnId: string;
  kind: ProposalKind;
  reason: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  baseRevision: number;
};

type Row = typeof proposals.$inferSelect;

type Sections = Record<string, string> | null;

function toDto(r: Row, shots: Map<string, Shot>): Proposal {
  const shot = shots.get(r.shotId);
  // `refs` carries asset ids for applying; the names are what people read.
  const { refs: _refs, ...after } = r.after as Record<string, unknown> & { refs?: unknown };
  return {
    id: r.id,
    shot_id: r.shotId,
    shot_code: shot?.code ?? '',
    turn_id: r.turnId,
    kind: r.kind as ProposalKind,
    reason: r.reason,
    before: r.before,
    after,
    // A prompt suggested over one that has since been replaced can't be used any more.
    status:
      r.status === 'pending' && r.kind === 'set_prompt' && shot && !unchanged(r, shot)
        ? 'stale'
        : (r.status as Proposal['status']),
    created_at: r.createdAt,
    decided_at: r.decidedAt,
  };
}

const shotMap = (db: Db, projectId: string) =>
  new Map(shotDtos(db, projectId).map((s) => [s.id, s]));

export function createProposal(db: Db, p: NewProposal): Proposal {
  const id = newId('prop');
  const row = {
    id,
    projectId: p.projectId,
    shotId: p.shotId,
    turnId: p.turnId,
    kind: p.kind,
    reason: p.reason,
    before: p.before,
    after: p.after,
    baseRevision: p.baseRevision,
    status: 'pending',
    reported: false,
    createdAt: now(),
    decidedAt: null,
  };
  db.insert(proposals).values(row).run();
  return toDto(row, shotMap(db, p.projectId));
}

export function listProposals(db: Db, projectId: string): Proposal[] {
  const shots = shotMap(db, projectId);
  return db
    .select()
    .from(proposals)
    .where(eq(proposals.projectId, projectId))
    .orderBy(asc(proposals.createdAt))
    .all()
    .map((r) => toDto(r, shots));
}

function row(db: Db, projectId: string, id: string): Row {
  const r = db
    .select()
    .from(proposals)
    .where(and(eq(proposals.id, id), eq(proposals.projectId, projectId)))
    .get();
  if (!r) throw notFound('Proposal');
  if (r.status !== 'pending') {
    throw conflict({
      code: 'PROPOSAL_DECIDED',
      message: `This suggestion is already ${r.status}.`,
    });
  }
  return r;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** True when the fields this proposal touches still hold what they held when it was made. */
function unchanged(r: Row, s: Shot): boolean {
  if (r.kind === 'revise_shot')
    return Object.entries(r.before).every(([k, v]) => same(s[k as keyof Shot], v));
  if (r.kind === 'set_refs') {
    const b = r.before as { pictures: string[]; voices: string[] };
    return (
      same(
        s.refs.filter((x) => x.role === 'picture').map((x) => x.name),
        b.pictures,
      ) &&
      same(
        s.refs.filter((x) => x.role === 'voice').map((x) => x.name),
        b.voices,
      )
    );
  }
  return samePrompt(s.prompt_sections, r.before.prompt_sections as Sections);
}

function decide(db: Db, id: string, status: string) {
  db.update(proposals).set({ status, decidedAt: now() }).where(eq(proposals.id, id)).run();
}

/**
 * Applies the Director's version, or the filmmaker's edit of a suggested prompt. A 409 if the
 * shot changed underneath it.
 */
export function acceptProposal(
  db: Db,
  projectId: string,
  id: string,
  { prompt_sections: edited }: AcceptProposalBody = {},
) {
  const r = row(db, projectId, id);
  if (edited && (r.kind !== 'set_prompt' || !joinPromptSections(edited))) {
    throw badRequest({
      code: 'BAD_EDIT',
      message:
        r.kind === 'set_prompt'
          ? 'The prompt is empty. Write something, or keep the old one.'
          : 'Only a suggested prompt can be edited.',
    });
  }
  const s = getShot(db, r.shotId);
  if (!unchanged(r, s)) {
    decide(db, id, 'stale');
    throw conflict({
      code: 'SHOT_CHANGED',
      message: `${s.code} changed since this was suggested. Ask the Director again.`,
    });
  }
  const a = edited
    ? { prompt_sections: edited, edited: true }
    : (r.after as Record<string, unknown>);
  if (r.kind === 'revise_shot') patchShot(db, s.id, { expected_revision: s.revision, ...a });
  else if (r.kind === 'set_refs')
    setMaterials(db, s.id, {
      expected_revision: s.revision,
      refs: a.refs as { asset_id: string; role: 'picture' | 'voice' }[],
    });
  else
    patchShot(db, s.id, {
      expected_revision: s.revision,
      prompt_sections: a.prompt_sections as Record<string, string>,
    });
  // The chat keeps what was approved, not what was first suggested.
  if (edited) db.update(proposals).set({ after: a }).where(eq(proposals.id, id)).run();
  decide(db, id, 'accepted');
  return {
    proposal: listProposals(db, projectId).find((p) => p.id === id)!,
    shot: getShot(db, s.id),
  };
}

/**
 * Saves a new prompt over the one a shot already has, so it is what renders next. The old one
 * stays in the suggestion, for restorePrompt.
 */
export function savePrompt(db: Db, p: NewProposal): Proposal {
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const { id } = createProposal(t, {
      ...p,
      kind: 'set_prompt',
      after: { ...p.after, auto: true },
    });
    const { proposal } = acceptProposal(t, p.projectId, id);
    // The Director did this itself, so it isn't told about it as the filmmaker's decision.
    t.update(proposals).set({ reported: true }).where(eq(proposals.id, id)).run();
    return proposal;
  });
}

/** Puts back the prompt a shot had before one of the Director's, unless it changed since. */
export function restorePrompt(db: Db, projectId: string, id: string) {
  const r = db
    .select()
    .from(proposals)
    .where(and(eq(proposals.id, id), eq(proposals.projectId, projectId)))
    .get();
  if (!r) throw notFound('Proposal');
  const old = r.before.prompt_sections as Sections;
  if (r.kind !== 'set_prompt' || r.status !== 'accepted' || !old || !joinPromptSections(old)) {
    throw conflict({ code: 'NO_OLD_PROMPT', message: 'There is no earlier prompt to go back to.' });
  }
  const s = getShot(db, r.shotId);
  if (!samePrompt(s.prompt_sections, r.after.prompt_sections as Sections)) {
    throw conflict({
      code: 'SHOT_CHANGED',
      message: `The prompt of ${s.code} changed after this one, so the earlier one wasn’t put back.`,
    });
  }
  const shot = patchShot(db, s.id, { expected_revision: s.revision, prompt_sections: old });
  db.update(proposals)
    .set({ status: 'declined', reported: false, decidedAt: now() })
    .where(eq(proposals.id, id))
    .run();
  return { proposal: listProposals(db, projectId).find((p) => p.id === id)!, shot };
}

export function declineProposal(db: Db, projectId: string, id: string) {
  row(db, projectId, id);
  decide(db, id, 'declined');
  return { proposal: listProposals(db, projectId).find((p) => p.id === id)!, shot: null };
}

/** What the filmmaker decided since the Director last heard, as a line for its next message. */
export function takeDecisions(db: Db, projectId: string, turnIds: Set<string>): string {
  const shots = shotMap(db, projectId);
  const done = db
    .select()
    .from(proposals)
    .where(and(eq(proposals.projectId, projectId), eq(proposals.reported, false)))
    .all()
    .filter((r) => r.status !== 'pending' && turnIds.has(r.turnId));
  if (!done.length) return '';
  db.update(proposals)
    .set({ reported: true })
    .where(
      inArray(
        proposals.id,
        done.map((r) => r.id),
      ),
    )
    .run();
  const what = {
    revise_shot: 'change to',
    set_refs: 'refs for',
    set_prompt: 'prompt for',
  } as const;
  const word = { accepted: 'accepted', declined: 'kept their own over', stale: 'could not use' };
  return (
    'Since your last reply the filmmaker ' +
    done
      .map(
        (r) =>
          `${word[r.status as keyof typeof word]} your ${what[r.kind as ProposalKind]} ${shots.get(r.shotId)?.code ?? 'a deleted shot'} (${r.id})${(r.after as { edited?: boolean }).edited ? ' with their own edits' : ''}`,
      )
      .join('; ') +
    '.'
  );
}
