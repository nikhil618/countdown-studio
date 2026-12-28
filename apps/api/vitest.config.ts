import { defineConfig } from 'vitest/config';

export default defineConfig({
  // These run whole journeys with real clips, beside a test that films in 3D on the processor. The
  // usual 5 s is too close on GitHub's machines.
  test: { testTimeout: 20_000 },
});
