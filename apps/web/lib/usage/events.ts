/** Bit positions are persisted in SQL: append only, migrate before expanding. */
export const USAGE_FEATURES = [
  {
    key: 'ai_subtitles',
    label: 'AI translation',
    action: 'Translated cues displayed for 5 seconds during advancing playback',
  },
  { key: 'notes', label: 'Notes', action: 'A note saved successfully' },
  { key: 'music', label: 'Music', action: 'At least 60 seconds of advancing music playback' },
  { key: 'multiview', label: 'Multiview', action: 'Two video players advancing together for 15 seconds' },
  { key: 'favorites', label: 'Favorites', action: 'A channel followed successfully' },
  { key: 'playlists', label: 'Music playlists', action: 'A track saved to a playlist successfully' },
  { key: 'search', label: 'Header search', action: 'A result selected from header search' },
] as const;
export type UsageFeature = (typeof USAGE_FEATURES)[number]['key'];
export type UsagePhase = 'exposed' | 'attempted' | 'succeeded' | 'failed';
export const USAGE_PHASES: UsagePhase[] = ['exposed', 'attempted', 'succeeded', 'failed'];
export interface UsageFlags {
  exposed: number;
  attempted: number;
  succeeded: number;
  failed: number;
  engaged: boolean;
}
export const emptyFlags = (): UsageFlags => ({
  exposed: 0,
  attempted: 0,
  succeeded: 0,
  failed: 0,
  engaged: false,
});
export function usageDay(now = Date.now()): string {
  return new Date(now + 9 * 3600_000).toISOString().slice(0, 10);
}
export function featureBit(feature: UsageFeature): number {
  return 1 << USAGE_FEATURES.findIndex((f) => f.key === feature);
}
export function mergeFlags(a: UsageFlags, b: UsageFlags): UsageFlags {
  return {
    exposed: a.exposed | b.exposed,
    attempted: a.attempted | b.attempted,
    succeeded: a.succeeded | b.succeeded,
    failed: a.failed | b.failed,
    engaged: a.engaged || b.engaged,
  };
}
export function eventFlags(feature: UsageFeature, phase: UsagePhase): UsageFlags {
  const bit = featureBit(feature);
  const flags = emptyFlags();
  flags.exposed = bit;
  if (phase !== 'exposed') flags.attempted = bit;
  flags[phase] = bit;
  flags.engaged = phase === 'succeeded';
  return flags;
}
export function validFlags(value: unknown): value is UsageFlags {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.engaged === 'boolean' &&
    USAGE_PHASES.every((k) => Number.isInteger(v[k]) && Number(v[k]) >= 0 && Number(v[k]) <= 127)
  );
}
