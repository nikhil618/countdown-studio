import { z } from 'zod';

/** Response of `GET /api/health`. Pod and LLM fields fill in from milestones 2 and 3. */
export const HealthResponse = z.object({
  ok: z.literal(true),
  service: z.literal('countdown-studio'),
  version: z.string(),
  /** Changes when an update means open pages have to reload. */
  build: z.string().optional(),
  uptime_s: z.number().nonnegative(),
  pods: z.object({
    total: z.number().int().nonnegative(),
    working: z.number().int().nonnegative(),
  }),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/** The FastAPI-style error body every route returns on failure. */
export const ErrorResponse = z.object({ detail: z.unknown() });
export type ErrorResponse = z.infer<typeof ErrorResponse>;
