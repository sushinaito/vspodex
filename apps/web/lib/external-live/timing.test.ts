import { expect, it } from 'vitest';
import { COLLAB_CACHE_MS, COLLAB_REFRESH_MS } from '@/lib/collaborators/refresh';
import { EXTERNAL_LIVE_CHECK_MS, EXTERNAL_LIVE_HANDOFF_MS, EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS, externalLiveVerifiedUntil } from './timing';

it('keeps renewal at twenty minutes and bounds display handover independently', () => {
  expect(EXTERNAL_LIVE_CHECK_MS).toBe(20*60_000);
  expect(EXTERNAL_LIVE_HANDOFF_MS).toBeGreaterThan(COLLAB_CACHE_MS+60_000+COLLAB_REFRESH_MS+30_000);
  expect(EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS).toBe(25*60_000);
  const checked='2026-09-16T10:00:00.000Z';
  expect(externalLiveVerifiedUntil(checked)).toBe('2026-09-16T10:25:00.000Z');
  expect(externalLiveVerifiedUntil(new Date(checked))).toBe(externalLiveVerifiedUntil(checked));
  expect(externalLiveVerifiedUntil(null)).toBeNull();
  expect(externalLiveVerifiedUntil('invalid')).toBeNull();
});
