import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  // Bundle the workspace package (TypeScript source); keep npm deps external.
  noExternal: ['@studio/shared'],
});
