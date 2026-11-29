import { getMusicPreferenceStore } from '@/lib/music/preference-store';
import {getMusicPickerStore} from '@/lib/music/picker-store';
import type { Platform } from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError } from '@/lib/db/undefined-table';
import { ANON_MUSIC_PICKER_USER_ID } from './local-pref';
import { createPickerCatalogCache, personalizePicker } from './picker-catalog';

/**
 * One picker option. Sourced from an approved performance row, joined to its
 * song (when assigned) and its primary channel. The shape is kept identical
 * to the M8 era's `MusicTrackRow` so the picker / mini-player components
 * don't need a redesign — only the underlying data source changed.
 */
export interface MusicTrackRow {
  /** Performance UUID (post-0013 migration). Old M8 callers used to read music_track.id here. */
  id: string;
  platform: Platform;
  platformVideoId: string;
  /** Display title — uses song.canonical_title when assigned, falls back to performance.title_raw. */
  title: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  isFavoriteChannel: boolean;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    accentColor: string | null;
    country: string | null;
  };
}

export interface MusicPreferenceRow {
  /** performance.id (post-0013 migration). */
  performanceId: string | null;
  autoplayEnabled: boolean;
  volume: number;
  resumePositionSeconds: number;
  track: MusicTrackRow | null;
}

/**
 * All approved + active performances, exposed as picker entries. Favourited
 * channels surface first, then alphabetical by channel display name, then by
 * canonical song title (or raw title when no song is assigned yet).
 *
 * Capped at 1000 — raised from 300 once the catalog grew past 300 eligible
 * rows and late-alphabet channels (蝶屋はなび, 藍沢エマ, 銀城サイネ) started
 * disappearing from the picker. Real fix is server-side search; until then,
 * 1000 leaves ~3× headroom over the current count.
 */
const getPickerCatalog = createPickerCatalogCache(() => loadPickerTracks(undefined, 1001));

export async function listMusicTracksForPicker(userProfileId: string): Promise<MusicTrackRow[]> {
  if (skipBuildTimeQuery()) return [];
  try {
    const catalog = await getPickerCatalog();
    const anonymous = userProfileId === ANON_MUSIC_PICKER_USER_ID;
    // A truncated public list cannot preserve favorite-first LIMIT semantics.
    // Above the cap, retain the original SQL ranking over the entire catalog.
    if (catalog.length > 1000) {
      return anonymous ? personalizePicker(catalog.slice(0, 1000), []) : await loadPickerTracks(userProfileId);
    }
    if (anonymous || catalog.length === 0) return personalizePicker(catalog, []);
    const favorites = await getMusicPickerStore().favorites(userProfileId, [...new Set(catalog.map((row) => row.channel.id))]);
    return personalizePicker(catalog, favorites);
  } catch (err) {
    if (isUndefinedTableError(err)) return [];
    throw err;
  }
}

async function loadPickerTracks(userProfileId?: string, limit = 1000): Promise<MusicTrackRow[]> {
  const rows = await getMusicPickerStore().picker(userProfileId, limit);
  return rows.map((r) =>
    rowToMusicTrack({
      id: r.id,
      platform: r.platform,
      platformVideoId: r.platformVideoId,
      title: r.canonicalTitle ?? r.titleRaw,
      thumbnailUrl: r.thumbnailUrl,
      durationSeconds: r.durationSeconds,
      channelId: r.channelId,
      channelSlug: r.channelSlug,
      channelDisplayName: r.channelDisplayName,
      channelAvatarUrl: r.channelAvatarUrl,
      channelAccentColor: r.channelAccentColor,
      channelCountry: r.channelCountry,
      isFavoriteChannel: r.favoriteId != null,
    }),
  );
}

/**
 * All approved + active performances for a single channel (looked up by
 * slug), in the same `MusicTrackRow` shape the picker uses. Backs the
 * `/music/artist/[slug]` page and the channel-shelf carousel on `/music`.
 * Falls back to `false` for `isFavoriteChannel` because the page is
 * channel-scoped — a follow-state badge is meaningless when every row
 * shares the same channel.
 */
export async function listMusicTracksByChannelSlug(slug: string): Promise<MusicTrackRow[]> {
  if (skipBuildTimeQuery()) return [];

  try {
    const rows = await getMusicPickerStore().byChannel(slug);
    return rows.map((r) =>
      rowToMusicTrack({
        id: r.id,
        platform: r.platform,
        platformVideoId: r.platformVideoId,
        title: r.canonicalTitle ?? r.titleRaw,
        thumbnailUrl: r.thumbnailUrl,
        durationSeconds: r.durationSeconds,
        channelId: r.channelId,
        channelSlug: r.channelSlug,
        channelDisplayName: r.channelDisplayName,
        channelAvatarUrl: r.channelAvatarUrl,
        channelAccentColor: r.channelAccentColor,
        channelCountry: r.channelCountry,
        isFavoriteChannel: false,
      }),
    );
  } catch (err) {
    if (isUndefinedTableError(err)) return [];
    throw err;
  }
}

export async function getMusicTrackByPerformanceId(performanceId: string): Promise<MusicTrackRow | null> {
  if (skipBuildTimeQuery()) return null;

  try {
    const rows = await getMusicPickerStore().byId(performanceId);

    const row = rows[0];
    if (!row) return null;
    return rowToMusicTrack({
      id: row.id,
      platform: row.platform,
      platformVideoId: row.platformVideoId,
      title: row.canonicalTitle ?? row.titleRaw,
      thumbnailUrl: row.thumbnailUrl,
      durationSeconds: row.durationSeconds,
      channelId: row.channelId,
      channelSlug: row.channelSlug,
      channelDisplayName: row.channelDisplayName,
      channelAvatarUrl: row.channelAvatarUrl,
      channelAccentColor: row.channelAccentColor,
      channelCountry: row.channelCountry,
      isFavoriteChannel: false,
    });
  } catch (err) {
    if (isUndefinedTableError(err)) return null;
    throw err;
  }
}

export async function getUserMusicPreference(userProfileId: string): Promise<MusicPreferenceRow> {
  if (skipBuildTimeQuery()) {
    return defaultMusicPreference();
  }

  let rows;
  try {
    rows = await getMusicPreferenceStore().read(userProfileId);
  } catch (err) {
    if (isUndefinedTableError(err)) return defaultMusicPreference();
    throw err;
  }

  const row = rows[0];
  if (!row) return defaultMusicPreference();

  // Only surface a track when the underlying performance is still approved
  // and active. A rejected/hidden one stays nullified — the user sees the
  // empty picker until they pick again.
  const stillVisible =
    row.id &&
    row.isActive &&
    row.reviewStatus === 'approved' &&
    row.channelId &&
    row.channelSlug &&
    row.channelDisplayName;

  const track = stillVisible
    ? rowToMusicTrack({
        id: row.id!,
        platform: row.platform!,
        platformVideoId: row.platformVideoId!,
        title: row.canonicalTitle ?? row.titleRaw!,
        thumbnailUrl: row.thumbnailUrl,
        durationSeconds: row.durationSeconds,
        channelId: row.channelId!,
        channelSlug: row.channelSlug!,
        channelDisplayName: row.channelDisplayName!,
        channelAvatarUrl: row.channelAvatarUrl,
        channelAccentColor: row.channelAccentColor,
        channelCountry: row.channelCountry,
        isFavoriteChannel: false,
      })
    : null;

  return {
    performanceId: row.performanceId,
    autoplayEnabled: row.autoplayEnabled,
    volume: row.volume,
    resumePositionSeconds: track
      ? clampResumePosition(row.resumePositionSeconds, track.durationSeconds)
      : 0,
    track,
  };
}

function defaultMusicPreference(): MusicPreferenceRow {
  return { performanceId: null, autoplayEnabled: false, volume: 60, resumePositionSeconds: 0, track: null };
}

function rowToMusicTrack(r: {
  id: string;
  platform: Platform;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  isFavoriteChannel: boolean;
  channelId: string;
  channelSlug: string;
  channelDisplayName: string;
  channelAvatarUrl: string | null;
  channelAccentColor: string | null;
  channelCountry: string | null;
}): MusicTrackRow {
  return {
    id: r.id,
    platform: r.platform,
    platformVideoId: r.platformVideoId,
    title: r.title,
    thumbnailUrl: r.thumbnailUrl,
    durationSeconds: r.durationSeconds,
    isFavoriteChannel: r.isFavoriteChannel,
    channel: {
      id: r.channelId,
      slug: r.channelSlug,
      displayName: r.channelDisplayName,
      avatarUrl: r.channelAvatarUrl,
      accentColor: r.channelAccentColor,
      country: r.channelCountry,
    },
  };
}

function clampResumePosition(value: unknown, durationSeconds: number | null): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (!durationSeconds || durationSeconds <= 0) return Math.min(raw, 43200);
  // Avoid resuming into the final few seconds of a completed song.
  if (raw >= Math.max(0, durationSeconds - 3)) return 0;
  return Math.min(raw, durationSeconds);
}
