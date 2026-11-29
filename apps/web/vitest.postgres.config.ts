import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config';

export default mergeConfig(base, defineConfig({
  test: {
    include: ['lib/subtitles/object-feedback.postgres.integration.ts', 'lib/search/clips.postgres.integration.ts', 'lib/youtube/comments.postgres.integration.ts', 'lib/external-live/flow.postgres.integration.ts', 'lib/external-live/cup-start.postgres.integration.ts', 'lib/external-live/cup-schedule.postgres.integration.ts', 'lib/actions/playlists/postgres.integration.ts', 'lib/notes/postgres.integration.ts', 'lib/chat/monitor.postgres.integration.ts', 'lib/collaborators/known-youtube-status.postgres.integration.ts', 'lib/streams/category-directory.postgres.integration.ts'],
    testTimeout: 15000, hookTimeout: 30000,
    fileParallelism: false, maxWorkers: 1, minWorkers: 1,
  },
}));
