// Renewal stays at twenty minutes (the shared SQL cooldown is authoritative).
export const EXTERNAL_LIVE_CHECK_MS = 20 * 60_000;

// A successful renewal must traverse the existing worker wake-up, 120s
// process cache, 60s CDN cache and 60s visible watch poll. Expiring the badge
// exactly when renewal becomes due creates a false unknown state every cycle.
// This fixed handover allowance adds no calls and never changes checkedAt.
export const EXTERNAL_LIVE_HANDOFF_MS = 5 * 60_000;
export const EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS =
  EXTERNAL_LIVE_CHECK_MS + EXTERNAL_LIVE_HANDOFF_MS;

export function externalLiveVerifiedUntil(checkedAt: string | Date | null): string | null {
  if (!checkedAt) return null;
  const checked = new Date(checkedAt).getTime();
  return Number.isFinite(checked)
    ? new Date(checked + EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS).toISOString()
    : null;
}
