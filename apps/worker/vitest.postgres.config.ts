import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/lib/snapshot-writers.postgres.integration.ts', 'src/lib/poll-lease.postgres.integration.ts', 'src/lib/chat/persistence.postgres.integration.ts', 'src/lib/worker-efficiency.postgres.integration.ts', 'src/lib/review-event.postgres.integration.ts', 'src/lib/cursor-review.postgres.integration.ts', 'src/lib/youtube-live-refresh-budget.postgres.integration.ts', 'src/lib/youtube-status.postgres.integration.ts', 'src/lib/clip/recovery.postgres.integration.ts', 'src/review/store.postgres.integration.ts', 'src/review/postgres-review.postgres.integration.ts'],
    testTimeout: 15000, hookTimeout: 30000,
    fileParallelism: false, maxWorkers: 1, minWorkers: 1,
  },
});
