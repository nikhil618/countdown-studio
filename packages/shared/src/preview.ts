import { z } from 'zod';

/** Longest side in pixels of the small copies of pictures: one for thumbnails, one for panels. */
export const PREVIEW_SIDES = [480, 1280] as const;
export type PreviewSide = (typeof PREVIEW_SIDES)[number];
export const PreviewSide = z.coerce.number().pipe(z.literal(PREVIEW_SIDES));

/** The address of a stored picture's small copy. Any other address is given back as it is. */
export const previewUrl = (url: string, side: PreviewSide) =>
  /^\/api\/files\/[^/?]+$/.test(url) ? `${url}/preview?side=${side}` : url;
