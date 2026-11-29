import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['src/youtube-comments-reserve.postgres.integration.ts', 'src/product-usage.postgres.integration.ts', 'src/youtube-admission.postgres.integration.ts', 'src/viewer-retention.postgres.integration.ts', 'src/subtitle-budget.postgres.integration.ts', 'src/type-manifest.postgres.integration.ts', 'src/query-abort.postgres.integration.ts', 'src/pipelining.postgres.integration.ts', 'src/viewer-snapshot-index.postgres.integration.ts'],
  testTimeout: 15000, hookTimeout: 15000, fileParallelism: false } });
