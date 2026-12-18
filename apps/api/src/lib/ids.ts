import { randomBytes } from 'node:crypto';

/** Opaque id with a readable prefix, for example `prj_3k9x…`. */
export function newId(prefix: 'prj' | 'shot' | 'ast'): string {
  return `${prefix}_${randomBytes(10).toString('base64url')}`;
}
