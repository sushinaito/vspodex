import { afterEach, describe, expect, it, vi } from 'vitest';
import { skipBuildTimeQuery } from './build-time';

afterEach(() => vi.unstubAllEnvs());

describe('build-time database fallback', () => {
  it.each(['', 'postgresql://placeholder'])('skips credential-free CI builds: %s', (url) => {
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    vi.stubEnv('DATABASE_URL', url);
    expect(skipBuildTimeQuery()).toBe(true);
  });

  it('does not bake empty pages when a deployment has a real database configured', () => {
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    vi.stubEnv('DATABASE_URL', 'postgresql://localhost/example');
    expect(skipBuildTimeQuery()).toBe(false);
  });

  it('never silently substitutes empty data at request time', () => {
    vi.stubEnv('NEXT_PHASE', 'phase-production-server');
    vi.stubEnv('DATABASE_URL', '');
    expect(skipBuildTimeQuery()).toBe(false);
  });
});
