'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { setMusicPreferenceAction } from '@/lib/actions/music';
import type { MusicPreferenceRow, MusicTrackRow } from '@/lib/music/queries';
import { readLocalMusicPreference, writeLocalMusicPreference } from '@/lib/music/local-pref';
import { musicActionErrorKey } from '@/lib/music/action-errors';
import { avatarAt } from '@/lib/img';
import { Icon } from '@/components/console/icon';
import { HoverableLink } from '@/components/hoverable-link';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import { NowPlayingHero } from '@/components/music/now-playing-hero';
import { QueueRail } from '@/components/music/queue-rail';
import { AddToPlaylistPopover } from '@/components/music/add-to-playlist-popover';
import { SavedPlaylistsShelf } from '@/components/music/saved-playlists-shelf';
import { TrackCard } from '@/components/music/track-card';
import { playbackBridge, usePlaybackState } from '@/components/music/playback-bridge';
import { useI18n } from '@/components/i18n-provider';
import styles from './music-picker.module.css';

// How many cards the explore grid renders when the user isn't actively
// searching. The implicit queue seeded when a user picks from the grid is
// bounded to this same window so the queue rail reflects "what I just saw"
// instead of dumping the entire catalog (200+). When a search query is
// active, this cap is bypassed so every match is shown — and the queue rail
// reflects every match too, since it's seeded from the same list.
const GRID_VISIBLE_TRACKS = 18;

export function MusicPickerClient({
  tracks,
  preference,
  shuffleSeed,
  localOnly = false,
  canSavePlaylists = true,
}: {
  tracks: MusicTrackRow[];
  preference: MusicPreferenceRow;
  shuffleSeed: string;
  localOnly?: boolean;
  canSavePlaylists?: boolean;
}) {
  const { t } = useI18n();
  const musicPlaylists = useMusicPlaylists();
  const playback = usePlaybackState();
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(preference.track?.id ?? null);
  const [autoplayEnabled, setAutoplayEnabled] = useState(preference.autoplayEnabled);
  const [pendingTrackId, setPendingTrackId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const [query, setQuery] = useState('');
  const [popoverState, setPopoverState] = useState<{ track: MusicTrackRow; anchor: HTMLElement | null } | null>(null);

  // Lock the shuffle seed at mount. The server hands us a fresh seed on every
  // render (the page is force-dynamic), so without this the grid reshuffles
  // whenever anything triggers `router.refresh()` or `revalidatePath('/music')`
  // — e.g. picking a track to save the preference, editing a playlist — and
  // the user sees the order change without having reloaded.
  const [stableShuffleSeed] = useState(shuffleSeed);
  const shuffledTracks = useMemo(() => shuffle(tracks, stableShuffleSeed), [stableShuffleSeed, tracks]);

  const selected = useMemo(
    () => shuffledTracks.find((t) => t.id === selectedTrackId) ?? preference.track ?? shuffledTracks[0] ?? null,
    [selectedTrackId, shuffledTracks, preference.track],
  );

  const heroTrack = useMemo(() => {
    if (musicPlaylists.currentTrack) return musicPlaylists.currentTrack as MusicTrackRow;
    return preference.track ?? musicPlaylists.activePlaylist?.items[0] ?? selected;
  }, [musicPlaylists.currentTrack, musicPlaylists.activePlaylist, preference.track, selected]);
  // Nothing chosen yet (first visit): the hero still offers the first shuffled
  // track so Play works in one tap, but it must read as a suggestion, not as
  // "now playing". The queue rail adopts that offer as the provider's current
  // track, so a current track equal to the offer still counts as unchosen
  // until it has actually played.
  const [offerPlayed, setOfferPlayed] = useState(false);
  const offeredTrackId = shuffledTracks[0]?.id ?? null;
  if (!offerPlayed && playback.isPlaying && playback.trackId === offeredTrackId) setOfferPlayed(true);
  const heroIsSuggestion = !offerPlayed
    && !preference.track
    && !musicPlaylists.activePlaylist
    && !shuffledTracks.some((track) => track.id === selectedTrackId)
    && (!musicPlaylists.currentTrack || musicPlaylists.currentTrack.id === offeredTrackId);

  const filteredTracks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return shuffledTracks;
    return shuffledTracks.filter((track) => {
      if (track.title.toLowerCase().includes(q)) return true;
      if (track.channel.displayName.toLowerCase().includes(q)) return true;
      return false;
    });
  }, [query, shuffledTracks]);

  const visibleGridTracks = useMemo(
    () => (query.trim() ? filteredTracks : filteredTracks.slice(0, GRID_VISIBLE_TRACKS)),
    [filteredTracks, query],
  );

  // Group tracks by channel for the channel shelves below the hero/grid.
  const channelGroups = useMemo(() => {
    const groups = new Map<string, { channel: MusicTrackRow['channel']; tracks: MusicTrackRow[] }>();
    filteredTracks.forEach((track) => {
      const existing = groups.get(track.channel.id);
      if (existing) existing.tracks.push(track);
      else groups.set(track.channel.id, { channel: track.channel, tracks: [track] });
    });
    return Array.from(groups.values()).filter((g) => g.tracks.length >= 2);
  }, [filteredTracks]);

  useEffect(() => {
    if (!localOnly) return;
    const stored = readLocalMusicPreference();
    const storedTrack = tracks.find((t) => t.id === stored.performanceId);
    setSelectedTrackId(storedTrack?.id ?? null);
    setAutoplayEnabled(storedTrack ? stored.autoplayEnabled : false);
  }, [localOnly, tracks]);

  function save(
    nextTrack: MusicTrackRow | null,
    nextAutoplay = autoplayEnabled,
    queueContext: { tracks: MusicTrackRow[]; sourceLabel: string | null } | { playlistId: string } | null = null,
  ) {
    const nextTrackId = nextTrack?.id ?? null;
    const prevTrackId = selectedTrackId;
    const prevAutoplay = autoplayEnabled;
    setError(null);
    setSelectedTrackId(nextTrackId);
    setAutoplayEnabled(nextTrack ? nextAutoplay : false);
    setPendingTrackId(nextTrackId);
    if (nextTrack) {
      if (queueContext && 'tracks' in queueContext) {
        // Implicit queue — clicking a track in /music's grid or a channel
        // shelf seeds skip/shuffle/repeat with the surrounding tracks so
        // the user can navigate without first creating a playlist.
        musicPlaylists.playTrackInQueue(nextTrack, queueContext.tracks, queueContext.sourceLabel);
      } else if (queueContext && 'playlistId' in queueContext) {
        musicPlaylists.playTrack(nextTrack, queueContext.playlistId);
      } else {
        musicPlaylists.playTrack(nextTrack, musicPlaylists.activePlaylistId);
      }
      playbackBridge.playTrack(nextTrack, { selection: 'persisted' });
    }

    if (localOnly) {
      const stored = readLocalMusicPreference();
      writeLocalMusicPreference({
        performanceId: nextTrackId,
        autoplayEnabled: nextTrack ? nextAutoplay : false,
        volume: stored.volume,
      });
      setPendingTrackId(null);
      return;
    }

    startTransition(async () => {
      const result = await setMusicPreferenceAction({
        performanceId: nextTrackId,
        autoplayEnabled: nextTrack ? nextAutoplay : false,
        volume: preference.volume,
      });
      setPendingTrackId(null);
      if (!result.ok) {
        setSelectedTrackId(prevTrackId);
        setAutoplayEnabled(prevAutoplay);
        setError(t(musicActionErrorKey(result.error)));
        return;
      }
      // The action already revalidates this route; do not request a second render.
    });
  }

  function pickTrack(track: MusicTrackRow, queue: MusicTrackRow[], sourceLabel: string | null) {
    const inActivePlaylist = musicPlaylists.activePlaylist?.items.some((item) => item.id === track.id) ?? false;
    if (canSavePlaylists && inActivePlaylist && musicPlaylists.activePlaylistId) {
      save(track, autoplayEnabled, { playlistId: musicPlaylists.activePlaylistId });
      return;
    }
    // Not in a saved playlist — seed the implicit queue from whichever list
    // the user picked from (the main grid or a channel shelf) so skip /
    // shuffle / repeat all work afterwards.
    save(track, autoplayEnabled, { tracks: queue, sourceLabel });
  }

  function pickPlaylist(playlistId: string) {
    const playlist = musicPlaylists.playlists.find((candidate) => candidate.id === playlistId);
    const firstTrack = playlist?.items[0];
    if (!playlist || !firstTrack) return;
    setError(null);
    setSelectedTrackId(firstTrack.id);
    // playPlaylist clears the implicit queue context, sets activePlaylistId,
    // and seeds currentTrack to the first item — exactly the "start this
    // playlist from the top" behavior the playlist page hero button uses.
    musicPlaylists.playPlaylist(playlistId);
    playbackBridge.playTrack(firstTrack, { selection: 'persisted' });
    // Persist the resolved track as the user's music preference so a refresh
    // resumes here. canSavePlaylists is true here (the shelf hides itself
    // otherwise), so we always take the server-write path.
    startTransition(async () => {
      const result = await setMusicPreferenceAction({
        performanceId: firstTrack.id,
        autoplayEnabled,
        volume: preference.volume,
      });
      if (!result.ok) {
        setError(t(musicActionErrorKey(result.error)));
        return;
      }
    });
  }

  function openAddPopover(track: MusicTrackRow, anchor: HTMLElement | null) {
    if (!canSavePlaylists) return;
    setPopoverState({ track, anchor });
  }

  function persistQueueRailPick(track: MusicTrackRow) {
    setError(null);
    setSelectedTrackId(track.id);

    if (localOnly) {
      const stored = readLocalMusicPreference();
      writeLocalMusicPreference({
        performanceId: track.id,
        autoplayEnabled: stored.autoplayEnabled,
        volume: stored.volume,
      });
      return;
    }

    startTransition(async () => {
      const result = await setMusicPreferenceAction({
        performanceId: track.id,
        autoplayEnabled,
        volume: preference.volume,
      });
      if (!result.ok) {
        setError(t(musicActionErrorKey(result.error)));
        return;
      }
    });
  }

  if (tracks.length === 0) {
    return (
      <div className="ts-cs-empty">
        <Icon name="music" size={20} />
        <p>{t('music.emptyCatalog')}</p>
      </div>
    );
  }

  return (
    <div className={`ts-music-page ${styles.picker}`}>
      {heroTrack ? (
        <NowPlayingHero
          track={heroTrack}
          suggested={heroIsSuggestion}
          canSavePlaylists={canSavePlaylists}
          onAddToPlaylist={(track) => openAddPopover(track, null)}
        />
      ) : (
        <div className="ts-music-hero">
          {/* Same responsive slots as the restored hero. A 96px empty row
              used to expand into a stacked 220px cover after local restore. */}
          <div className="ts-music-hero__inner">
            <div className="ts-music-hero__art" aria-hidden>
              <span className="ts-music-hero__art-empty"><Icon name="music" size={32} /></span>
            </div>
            <div className="ts-music-hero__meta">
              <div className="ts-music-hero__kicker"><Icon name="music" size={11} /> {t('music.emptyHeroKicker')}</div>
              <h2 className="ts-music-hero__title">{t('music.emptyHeroTitle')}</h2>
              <p className="ts-music-hero__empty-sub">{t('music.emptyHeroSub')}</p>
            </div>
            <div className="ts-music-hero__controls" aria-hidden />
          </div>
        </div>
      )}

      <div className="ts-music-layout">
        <div className="ts-music-layout__col">
          {error && <p className="ts-music-error">{error}</p>}

          {canSavePlaylists && (
            <SavedPlaylistsShelf
              playlists={musicPlaylists.playlists}
              activePlaylistId={musicPlaylists.activePlaylistId}
              playingTrackId={playback.trackId}
              isPlaying={playback.isPlaying}
              onPlay={pickPlaylist}
            />
          )}

          <div className="ts-music-search">
            <Icon name="search" size={13} />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('music.searchPlaceholder')}
              aria-label={t('music.searchAria')}
            />
            {query && (
              <button
                type="button"
                className="ts-music-search__clear"
                onClick={() => setQuery('')}
                aria-label={t('music.clearSearch')}
                title={t('music.clearSearch')}
              >
                <Icon name="x" size={11} />
              </button>
            )}
            <span className="ts-music-search__count" aria-live="polite">
              {filteredTracks.length === tracks.length
                ? t('music.trackCount', { count: tracks.length })
                : t('music.trackCountFiltered', { count: filteredTracks.length, total: tracks.length })}
            </span>
          </div>

          {filteredTracks.length === 0 ? (
            <div className="ts-music-grid__empty">
              <Icon name="search" size={16} />
              <p>{t('music.noResults', { query })}</p>
            </div>
          ) : (
            <>
              <div className="ts-music-grid">
                {visibleGridTracks.map((track) => (
                  <TrackCard
                    key={track.id}
                    track={track}
                    isSelected={selectedTrackId === track.id}
                    isPlaying={playback.trackId === track.id && playback.isPlaying}
                    busy={pendingTrackId === track.id}
                    canSavePlaylists={canSavePlaylists}
                    onPlay={() => pickTrack(track, visibleGridTracks, t('music.exploreSource'))}
                    onAdd={(anchor) => openAddPopover(track, anchor)}
                  />
                ))}
              </div>
              {/* /songs has no rail item; this is its way in from the music side. */}
              <p className={styles.songsLink}>
                <HoverableLink href="/songs" prefetch={false} className="ts-link">
                  {t('music.browseSongs')} →
                </HoverableLink>
              </p>

              {channelGroups.slice(0, 3).map((group) => (
                <ChannelShelf
                  key={group.channel.id}
                  channel={group.channel}
                  tracks={group.tracks}
                  selectedTrackId={selectedTrackId}
                  pendingTrackId={pendingTrackId}
                  playingTrackId={playback.isPlaying ? playback.trackId : null}
                  canSavePlaylists={canSavePlaylists}
                  onPlay={(track) => pickTrack(track, group.tracks, group.channel.displayName)}
                  onAdd={openAddPopover}
                />
              ))}
            </>
          )}
        </div>

        <QueueRail
          fallbackTracks={shuffledTracks}
          currentTrack={heroTrack}
          suggested={heroIsSuggestion}
          onTrackPicked={persistQueueRailPick}
        />
      </div>

      {canSavePlaylists && popoverState && (
        <AddToPlaylistPopover
          track={popoverState.track}
          anchor={popoverState.anchor}
          onClose={() => setPopoverState(null)}
        />
      )}
    </div>
  );
}

function shuffle<T>(input: readonly T[], seed: string): T[] {
  const out = input.slice();
  let state = hashSeed(seed);
  for (let i = out.length - 1; i > 0; i--) {
    state = nextSeed(state);
    const j = Math.floor((state / 0x100000000) * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0 || 1;
}

function nextSeed(seed: number): number {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0;
}

function ChannelShelf({
  channel,
  tracks,
  selectedTrackId,
  pendingTrackId,
  playingTrackId,
  canSavePlaylists,
  onPlay,
  onAdd,
}: {
  channel: MusicTrackRow['channel'];
  tracks: MusicTrackRow[];
  selectedTrackId: string | null;
  pendingTrackId: string | null;
  playingTrackId: string | null;
  canSavePlaylists: boolean;
  onPlay: (track: MusicTrackRow) => void;
  onAdd: (track: MusicTrackRow, anchor: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const accent = channel.accentColor ?? 'var(--ts-accent)';
  const avatar = avatarAt(channel.avatarUrl, 36);
  const railRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState<{ atStart: boolean; atEnd: boolean }>({ atStart: true, atEnd: false });

  const updateEdges = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    // 1px slack guards against subpixel scroll positions on hi-DPI.
    const atStart = el.scrollLeft <= 1;
    const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
    setEdges((prev) => (prev.atStart === atStart && prev.atEnd === atEnd ? prev : { atStart, atEnd }));
  }, []);

  useEffect(() => {
    updateEdges();
    const el = railRef.current;
    if (!el) return;
    el.addEventListener('scroll', updateEdges, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateEdges) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', updateEdges);
      ro?.disconnect();
    };
  }, [updateEdges, tracks.length]);

  const scrollByPage = (direction: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    // Page-by-viewport so each click advances roughly one row of cards.
    el.scrollBy({ left: direction * el.clientWidth, behavior: 'smooth' });
  };

  const channelHref = `/music/artist/${channel.slug}`;
  return (
    <section
      className="ts-music-shelf"
      style={{ '--ts-shelf-accent': accent } as React.CSSProperties}
      aria-label={t('music.channelSongsAria', { channel: channel.displayName })}
    >
      <header className="ts-music-shelf__head">
        <HoverableLink
          href={channelHref}
          prefetch={false}
          className="ts-music-shelf__avatar"
          aria-label={channel.displayName}
        >
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={avatar} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
          ) : (
            <span aria-hidden>{channel.displayName.slice(0, 1)}</span>
          )}
        </HoverableLink>
        <div>
          <HoverableLink href={channelHref} prefetch={false} className="ts-music-shelf__name">
            {channel.displayName}
          </HoverableLink>
          <div className="ts-music-shelf__sub">{t('music.channelShelfSub', { count: tracks.length })}</div>
        </div>
        <div className="ts-music-shelf__actions">
          <HoverableLink href={channelHref} prefetch={false} className="ts-btn ts-btn--ghost ts-music-shelf__more">
            <Icon name="chevR" size={11} /> {t('music.viewChannel')}
          </HoverableLink>
          <button
            type="button"
            className="ts-music-shelf__nav"
            onClick={() => scrollByPage(-1)}
            disabled={edges.atStart}
            aria-label={t('music.shelfPrev', { channel: channel.displayName })}
          >
            <Icon name="chevL" size={14} />
          </button>
          <button
            type="button"
            className="ts-music-shelf__nav"
            onClick={() => scrollByPage(1)}
            disabled={edges.atEnd}
            aria-label={t('music.shelfNext', { channel: channel.displayName })}
          >
            <Icon name="chevR" size={14} />
          </button>
        </div>
      </header>
      <div className="ts-music-shelf__rail" ref={railRef}>
        {tracks.map((track) => (
          <div className="ts-music-shelf__rail-item" key={track.id}>
            <TrackCard
              track={track}
              isSelected={selectedTrackId === track.id}
              isPlaying={playingTrackId === track.id}
              busy={pendingTrackId === track.id}
              canSavePlaylists={canSavePlaylists}
              onPlay={() => onPlay(track)}
              onAdd={(anchor) => onAdd(track, anchor)}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
