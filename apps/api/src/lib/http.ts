import type { z } from 'zod';

/** An error with an HTTP status; the app's error handler turns it into `{ detail }`. */
export class HttpError extends Error {
  constructor(
    public statusCode: number,
    public detail: unknown,
  ) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
}

export const notFound = (what: string) => new HttpError(404, `${what} not found`);
export const conflict = (detail: unknown) => new HttpError(409, detail);
export const badRequest = (detail: unknown) => new HttpError(400, detail);

/** Parses a request body or query with zod; invalid input is a 422 with the issues. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value ?? {});
  if (!r.success) {
    throw new HttpError(
      422,
      r.error.issues.map((i) => ({ loc: i.path, msg: i.message, type: i.code })),
    );
  }
  return r.data;
}

export const now = () => new Date().toISOString();
