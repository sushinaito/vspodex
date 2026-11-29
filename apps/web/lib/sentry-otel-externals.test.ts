import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config.mjs';

describe('Sentry server bundling', () => {
  it('retains OpenTelemetry externalization after the real Sentry config wrapper', () => {
    expect(nextConfig.serverExternalPackages).toContain('@opentelemetry/api');
    expect(nextConfig.transpilePackages).toContain('@tsukimi/db');
  });
});
