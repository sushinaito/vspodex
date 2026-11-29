/**
 * Worker request cadence (R2): how long YouTube channel metadata
 * (channels.list) stays fresh per link, default 6 h. 0 restores channels.list
 * on every poll and in external-live discovery.
 */
export function channelMetaRefreshMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHANNEL_META_REFRESH_MS;
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : 21_600_000;
}
