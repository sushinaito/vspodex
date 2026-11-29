import type { MusicTrackRow } from '@/lib/music/queries';
import { formatTimecode } from '@/lib/utils';

export function formatDuration(totalSeconds: number | null | undefined): string {
  if (totalSeconds == null) return '—';
  return formatTimecode(normalizeMusicDurationSeconds(totalSeconds) ?? 0);
}

export function normalizeMusicDurationSeconds(totalSeconds: number | null | undefined): number | null {
  if (totalSeconds == null || !Number.isFinite(totalSeconds) || totalSeconds <= 0) return null;
  return Math.floor(totalSeconds);
}

/**
 * Derive a stable hue (0–360) from a track's channel — used to tint the
 * now-playing hero / mini-strip ambient glow when the channel doesn't carry
 * an explicit accent. Hashing the channel id keeps the tint consistent across
 * page loads even if the channel's accent column is null.
 */
export function hueFromChannel(track: MusicTrackRow | null | undefined): number {
  if (!track) return 220;
  const accent = track.channel.accentColor;
  if (accent && accent.startsWith('#')) {
    const fromHex = hueFromHex(accent);
    if (fromHex != null) return fromHex;
  }
  return hueFromString(track.channel.id);
}

export function hueOffset(hue: number, delta = 50): number {
  return (((hue + delta) % 360) + 360) % 360;
}

export function hueFromHex(hex: string): number | null {
  const cleaned = hex.replace('#', '').trim();
  if (cleaned.length !== 3 && cleaned.length !== 6) return null;
  const expand = cleaned.length === 3
    ? cleaned.split('').map((c) => c + c).join('')
    : cleaned;
  const r = parseInt(expand.slice(0, 2), 16) / 255;
  const g = parseInt(expand.slice(2, 4), 16) / 255;
  const b = parseInt(expand.slice(4, 6), 16) / 255;
  if ([r, g, b].some(Number.isNaN)) return null;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h = 0;
  switch (max) {
    case r: h = ((g - b) / d + (g < b ? 6 : 0)) * 60; break;
    case g: h = ((b - r) / d + 2) * 60; break;
    case b: h = ((r - g) / d + 4) * 60; break;
  }
  return Math.round(h);
}

function hueFromString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}
