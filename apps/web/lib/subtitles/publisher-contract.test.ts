import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(new URL('../../../../packages/db/migrations/0059_subtitle_runner_access.sql', import.meta.url), 'utf8');

describe('subtitle publisher locking', () => {
  it('keeps the global storage lock and legacy per-track lock in the SQL write path', () => {
    expect(migration).toMatch(/pg_advisory_xact_lock\(hashtextextended\('subtitle-publish-storage'/);
    expect(migration).toMatch(/pg_advisory_xact_lock\(hashtextextended\('subtitle-track:youtube:'/);
  });
});
