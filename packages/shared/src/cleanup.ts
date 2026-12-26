import { z } from 'zod';

/** How old something must be to be cleaned up, in days. 0 is any age. */
export const CLEANUP_AGES = [0, 1, 7, 30] as const;
export const CleanupAge = z.coerce.number().pipe(z.literal(CLEANUP_AGES));

const Pile = z.object({ count: z.number().int(), bytes: z.number() });
/** What a clean up would delete, and the space it takes on disk. */
export const Cleanup = z.object({
  /** Everything the studio keeps: pictures, clips and saved take data. */
  total_bytes: z.number(),
  /** Shot takes that are not in the cut, nor the newest of a shot with none there. */
  takes: Pile,
  /** Options and views a finished asset build didn't use. */
  pictures: Pile,
  /** Files nothing in the studio uses any more, like those of takes deleted before. */
  leftovers: Pile,
});
export type Cleanup = z.infer<typeof Cleanup>;
export const CLEANUP_PILES = ['takes', 'pictures', 'leftovers'] as const;
export type CleanupPile = (typeof CLEANUP_PILES)[number];

export const CleanupBody = z.object({
  older_than_days: CleanupAge,
  piles: z.array(z.enum(CLEANUP_PILES)).min(1),
});
export type CleanupBody = z.infer<typeof CleanupBody>;

export const CleanupResult = z.object({
  takes: z.number().int(),
  pictures: z.number().int(),
  files: z.number().int(),
  freed_bytes: z.number(),
});
export type CleanupResult = z.infer<typeof CleanupResult>;
