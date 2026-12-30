import { JOIN_FRAMES, MAX_FRAMES } from '@studio/shared';
import type { EndTake, HeldTake, StartTake, TakeFile } from '../db/schema.js';
import { isLink, type ComfyGraph } from './graph.js';

/** The studio's own ComfyUI nodes (pod/countdown_continuity), added to H3 workflows as sent. */
export const HOLD_CLASS = 'CountdownHoldEnds';
export const SAVE_CLASS = 'CountdownSaveTake';
export const STUDIO_NODES = [HOLD_CLASS, SAVE_CLASS];
export const READ_CLASS = 'CountdownReadClip';
const LOOK_CLASS = 'CountdownHoldLook';
/** Added later: a pod with an older copy of the folder lacks these. */
export const EXTRA_NODES = [READ_CLASS, LOOK_CLASS];
/** Added after those. */
export const PART_CLASS = 'CountdownRedoPart';
const PART_ID = 'studio_part';
const HOLD_ID = 'studio_hold';
const LOOK_ID = 'studio_look';
export const SAVE_ID = 'studio_save';

const H3_LATENTS = new Set([
  'MiniMaxH3ReferenceToVideo',
  'MiniMaxH3ImageToVideo',
  'EmptyMiniMaxH3LatentAV',
]);

/** The one sampler that starts from H3's empty latent, or undefined for any other workflow. */
export function h3Sampler(graph: ComfyGraph): string | undefined {
  const found = Object.entries(graph).filter(([, n]) => {
    const from = n.inputs.latent_image;
    return isLink(from) && H3_LATENTS.has(graph[from[0]]?.class_type ?? '');
  });
  return found.length === 1 ? found[0]![0] : undefined;
}

type Named = { name: string; clip?: true };
export type HeldTakes = {
  start?: Pick<StartTake, 'drop' | 'sound'> & Named;
  end?: Pick<EndTake, 'skip'> & Named;
  look?: Named;
  /** The take a part is made again of. Its joined ends are in it already. */
  part?: Named & { first: number; last: number };
};
type Inputs = { joins?: Joins; part?: HeldTake & { first: number; last: number } };
type Joins = { after?: StartTake; before?: EndTake; look?: HeldTake };

/** Does joining these need the nodes that came after the first two? */
export const needsExtras = (j?: Joins) => !!(j?.look || j?.after?.clip || j?.before?.clip);

/** The takes a job is made from, by the names their files have on the pod. */
export async function namedTakes(
  { joins, part }: Inputs,
  nameOf: (f: TakeFile) => string | Promise<string>,
): Promise<HeldTakes> {
  const { after, before, look } = joins ?? {};
  const named = async (t: HeldTake) => ({
    name: await nameOf(t.file),
    ...(t.clip && { clip: t.clip }),
  });
  if (part) return { part: { ...(await named(part)), first: part.first, last: part.last } };
  return {
    ...(after && { start: { ...(await named(after)), drop: after.drop, sound: after.sound } }),
    ...(before && { end: { ...(await named(before)), skip: before.skip } }),
    ...(look && { look: await named(look) }),
  };
}

/** H3's video and audio VAE in a workflow: the ones its own latent node uses, else the decoders'. */
export function h3Vaes(graph: ComfyGraph) {
  const link = (type: RegExp, input: string) =>
    Object.values(graph)
      .filter((n) => type.test(n.class_type))
      .map((n) => n.inputs[input])
      .find(isLink);
  const vae = link(/^MiniMaxH3/, 'vae') ?? link(/^VAEDecode(Tiled)?$/, 'vae');
  const audio_vae = link(/^MiniMaxH3/, 'audio_vae') ?? link(/^VAEDecodeAudio(Tiled)?$/, 'vae');
  return vae && audio_vae ? { vae, audio_vae } : undefined;
}

/** Frames read from a clip for its look: enough to know it by, without filling the pod's memory. */
const LOOK_FRAMES = 124;

/**
 * A copy of an H3 graph that saves its take data and holds the given takes at its ends. Any
 * other graph comes back as it is.
 */
export function wireTakes(
  graph: ComfyGraph,
  o: { save: boolean; held?: HeldTakes | null },
): ComfyGraph {
  const id = h3Sampler(graph);
  if (!id) return graph;
  const g = structuredClone(graph);
  const { start, end, look, part } = o.held ?? {};
  const vaes = h3Vaes(graph);
  /** Adds the node that makes take data from a finished clip, and gives its output. */
  const read = (end: string, clip: string, start: number, frames: number) => {
    const node = `studio_read_${end}`;
    g[node] = {
      class_type: READ_CLASS,
      inputs: { clip, ...vaes, start, frames },
      _meta: { title: 'Read a finished take' },
    };
    return [node, 0];
  };
  if (part) {
    g[PART_ID] = {
      class_type: PART_CLASS,
      inputs: {
        latent: g[id]!.inputs.latent_image,
        ...{ first: part.first, last: part.last },
        ...(part.clip
          ? { take_latent: read('part', part.name, 0, MAX_FRAMES) }
          : { take: part.name }),
      },
      _meta: { title: 'Make part of a take again' },
    };
    g[id]!.inputs.latent_image = [PART_ID, 0];
  }
  if (start || end) {
    g[HOLD_ID] = {
      class_type: HOLD_CLASS,
      inputs: {
        latent: g[id]!.inputs.latent_image,
        ...(start && {
          // A clip is read from its first held frame, so the rest is dropped as usual.
          ...(start.clip
            ? {
                start_latent: read(
                  'start',
                  start.name,
                  -start.drop - JOIN_FRAMES,
                  start.drop + JOIN_FRAMES,
                ),
              }
            : { start_take: start.name }),
          start_drop: start.drop,
          start_sound: start.sound,
        }),
        ...(end &&
          (end.clip
            ? { end_latent: read('end', end.name, end.skip, JOIN_FRAMES + 17), end_skip: 0 }
            : { end_take: end.name, end_skip: end.skip })),
      },
      _meta: { title: 'Hold the joined takes' },
    };
    g[id]!.inputs.latent_image = [HOLD_ID, 0];
  }
  let made = id;
  if (look) {
    // Everything that used the sampler's result uses the corrected one, the saved data too.
    for (const n of Object.values(g))
      for (const [k, v] of Object.entries(n.inputs))
        if (isLink(v) && v[0] === id) n.inputs[k] = [LOOK_ID, 0];
    g[LOOK_ID] = {
      class_type: LOOK_CLASS,
      inputs: {
        ...{ latent: [id, 0], held_start: !!start, held_end: !!end },
        ...(look.clip
          ? { look_latent: read('look', look.name, 0, LOOK_FRAMES) }
          : { look_take: look.name }),
      },
      _meta: { title: 'Hold the look' },
    };
    made = LOOK_ID;
  }
  if (o.save)
    g[SAVE_ID] = {
      class_type: SAVE_CLASS,
      inputs: { latent: [made, 0], filename_prefix: 'studio/take' },
      _meta: { title: 'Save take data' },
    };
  return g;
}

/** A held run has to land on H3's own steps, which clips of 17n + 5 frames do. */
export const canHold = (frames: number | undefined) =>
  frames !== undefined && frames % 17 === JOIN_FRAMES % 17;
