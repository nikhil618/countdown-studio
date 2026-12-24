import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  // Bundle the workspace packages (TypeScript source) and what only they use; keep npm deps external.
  noExternal: ['@studio/shared', '@studio/blockout', 'three'],
});
