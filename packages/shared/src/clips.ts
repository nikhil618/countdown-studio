import { z } from 'zod';

/**
 * How a shot's clip is made. `take`: one unbroken camera take. `cuts`: one clip with a few timed
 * hard cuts inside. `action`: the same with quick cuts, rendered with the action workflow.
 */
export const ShotStyle = z.enum(['take', 'cuts', 'action']);
export type ShotStyle = z.infer<typeof ShotStyle>;

export const STYLE_LABEL: Record<ShotStyle, string> = {
  take: 'One take',
  cuts: 'Cuts inside',
  action: 'Action',
};

/**
 * How a project's story is broken up. `cuts`: into clips that each play one stretch of the story,
 * with timed cuts inside. `takes`: into shots with a single view each.
 */
export const ProjectPattern = z.enum(['cuts', 'takes']);
export type ProjectPattern = z.infer<typeof ProjectPattern>;

/** The style a new shot starts with. */
export const patternStyle = (p: ProjectPattern): ShotStyle => (p === 'cuts' ? 'cuts' : 'take');

/** How long one view stays on screen, in seconds, before a check speaks up. */
export const VIEW_SECONDS: Record<'cuts' | 'action', { min: number; max: number }> = {
  cuts: { min: 1.3, max: 6 },
  action: { min: 0.7, max: 2.4 },
};

/** The tag of one view in a prompt, and the time its cut comes at when it opens with one. */
const VIEW = /\[Shot (\d+)\](?:\s*At\s+(\d{1,2}):(\d{2}(?:\.\d+)?))?/gi;

/** Every view a prompt's description sets, with the second it starts at; null when none is given. */
export function clipViews(description: string): { number: number; at: number | null }[] {
  return [...description.matchAll(VIEW)].map((m) => ({
    number: Number(m[1]),
    at: m[2] === undefined ? null : Number(m[2]) * 60 + Number(m[3]),
  }));
}

/** The seconds at which a sent prompt asks for a cut. */
export const askedCuts = (prompt: string): number[] =>
  clipViews(prompt).flatMap((v) => (v.at === null ? [] : [v.at]));
