import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // No test may reach the live servers (ruling R32): see test/guard.ts.
    setupFiles: ['./test/guard.ts'],
  },
});
