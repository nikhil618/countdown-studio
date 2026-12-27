import { randomBytes } from 'node:crypto';

/** Opaque id with a readable prefix, for example `prj_3k9x…`. */
export function newId(
  prefix:
    | 'prj'
    | 'shot'
    | 'ast'
    | 'pod'
    | 'wf'
    | 'job'
    | 'prop'
    | 'turn'
    | 'build'
    | 'batch'
    | 'prob'
    | 'exp'
    | 'blk'
    | 'board'
    | 'bchat'
    | 'imp',
): string {
  return `${prefix}_${randomBytes(10).toString('base64url')}`;
}
