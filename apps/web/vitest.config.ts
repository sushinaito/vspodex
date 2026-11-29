import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url)),
    },
  },
  test: {
    // Vitest 2 gives one fork per spare core (half the cores in watch mode).
    // On CI's 2-core runner that is a single fork for the whole web suite,
    // which keeps running alone for minutes after the worker suite finishes
    // and leaves a core idle. Only 2-CPU machines change; every other machine
    // keeps Vitest's run and watch defaults.
    maxWorkers: availableParallelism() === 2 ? 2 : undefined,
  },
});
