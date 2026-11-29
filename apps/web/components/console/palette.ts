/**
 * Channel-palette assignment. Hash-buckets a channel ID into one of 8 named
 * palette keys. Stable per channel — same ID always maps to the same key,
 * across renders and across machines, so a channel's accent stripe is
 * consistent everywhere it appears.
 *
 * If/when a `palette` column lands on `channels`, swap `paletteFor` for a
 * direct lookup that falls back to this helper.
 */

type PaletteKey =
  | 'camellia'
  | 'violet'
  | 'amber'
  | 'cyan'
  | 'emerald'
  | 'coral'
  | 'blue'
  | 'pink';

const PALETTE_KEYS: PaletteKey[] = [
  'camellia',
  'violet',
  'amber',
  'cyan',
  'emerald',
  'coral',
  'blue',
  'pink',
];

const PALETTE_COLORS: Record<PaletteKey, { a: string; b: string; cssVar: string }> = {
  camellia: { a: '#f02868', b: '#a8174a', cssVar: 'var(--ts-pal-camellia)' },
  violet:   { a: '#8b5cf6', b: '#6d28d9', cssVar: 'var(--ts-pal-violet)' },
  amber:    { a: '#f59e0b', b: '#b45309', cssVar: 'var(--ts-pal-amber)' },
  cyan:     { a: '#22d3ee', b: '#0e7490', cssVar: 'var(--ts-pal-cyan)' },
  emerald:  { a: '#10b981', b: '#047857', cssVar: 'var(--ts-pal-emerald)' },
  coral:    { a: '#fb7185', b: '#be123c', cssVar: 'var(--ts-pal-coral)' },
  blue:     { a: '#3b82f6', b: '#1d4ed8', cssVar: 'var(--ts-pal-blue)' },
  pink:     { a: '#ec4899', b: '#9d174d', cssVar: 'var(--ts-pal-pink)' },
};

function hash(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function paletteKeyFor(channelId: string): PaletteKey {
  return PALETTE_KEYS[hash(channelId) % PALETTE_KEYS.length]!;
}

export function paletteFor(channelId: string) {
  return PALETTE_COLORS[paletteKeyFor(channelId)];
}

/**
 * Pick the accent color for a channel. Prefers the canonical `accentColor`
 * from `channels.accent_color` (e.g. VSpo member palette) and falls back to
 * a hash-derived bucket so unmapped channels still get a stable accent.
 */
export function accentFor(channel: { id: string; accentColor: string | null }): string {
  return channel.accentColor ?? paletteFor(channel.id).cssVar;
}
