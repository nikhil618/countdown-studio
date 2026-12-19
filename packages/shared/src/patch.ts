import { z } from 'zod';

/**
 * Every field optional, with no defaults filled in. Zod 4's `.partial()` still applies a
 * field's default, so a patch naming one field would reset all the others.
 */
export function patchOf<S extends z.ZodRawShape>(schema: z.ZodObject<S>) {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).map(([k, v]) => [
      k,
      (v instanceof z.ZodDefault ? (v.unwrap() as z.ZodType) : (v as z.ZodType)).optional(),
    ]),
  );
  return z.object(shape) as unknown as ReturnType<z.ZodObject<S>['partial']>;
}
