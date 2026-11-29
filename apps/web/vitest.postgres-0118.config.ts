import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config';

// The external-live flow suite once more, with migration 0118 installed
// (`TSUKIMI_FLOW_POST_0118`): every flow, cap and cadence it proves must hold
// with the 3-minute cadence function, the scheduled opener and the
// schedule-based hint in place, plus its scheduled-window cases.
export default mergeConfig(base, defineConfig({
  test: {
    include: ['lib/external-live/flow.postgres.integration.ts'],
    env: { TSUKIMI_FLOW_POST_0118: '1' },
    testTimeout: 15000, hookTimeout: 30000,
    fileParallelism: false, maxWorkers: 1, minWorkers: 1,
  },
}));
