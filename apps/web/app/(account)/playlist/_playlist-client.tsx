'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { usePlaylist } from '@/components/console/queue-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import type { MusicPlaylistTrack } from '@/lib/playlists/types';
import { MiniPlayerStrip } from '@/components/music/mini-player-strip';
import { PlaylistDetail } from '@/components/music/playlist-detail';
import { AddToPlaylistPopover } from '@/components/music/add-to-playlist-popover';
import type { RecentlyPlayedItem } from '@/lib/listening-history/queries';
import { RecentlyPlayedRail } from './_recently-played';
import { StreamPlaylists } from './_stream-playlists';

type Tab = 'streams' | 'music' | 'clips';

interface PlaylistClientProps {
  recentlyPlayed?: RecentlyPlayedItem[];
  clipPlaylist?: ReactNode;
}

export function PlaylistClient({ recentlyPlayed = [], clipPlaylist }: PlaylistClientProps) {
  const { t } = useI18n();
  const router = useRouter();
  const { playlist, playlists: streamPlaylists, hydrated, canSave } = usePlaylist();
  const musicPlaylists = useMusicPlaylists();
  const [tab, setTab] = useState<Tab | null>(null);
  const [popoverState, setPopoverState] = useState<{
    track: MusicPlaylistTrack;
    anchor: HTMLElement | null;
  } | null>(null);
  const hasStreamPlaylists = playlist.length > 0 || streamPlaylists.some((p) => !p.isDefault);
  const streamItemCount = streamPlaylists.length > 0
    ? streamPlaylists.reduce((sum, p) => sum + (p.isDefault ? playlist.length : p.streamIds.length), 0)
    : playlist.length;

  if (!clipPlaylist && (!hydrated || !musicPlaylists.hydrated)) {
    return (
      <div className="ts-playlist" aria-busy="true">
        <div className="ts-playlist__toolbar">
          <div className="ts-playlist__summary">
            <span className="ts-playlist__summary-num">--</span>
            <span>{t('common.loading')}</span>
          </div>
        </div>
        <div className="ts-playlist__skeleton" />
      </div>
    );
  }

  if (!clipPlaylist && (!canSave || !musicPlaylists.canSave)) {
    return (
      <div className="ts-playlist-empty">
        <Icon name="list" size={20} />
        <h2>{t('playlist.loginTitle')}</h2>
        <p>{t('playlist.loginDescription')}</p>
        <div className="ts-playlist-empty__actions">
          <Link href="/login?next=/playlist" className="ts-btn ts-btn--primary">
            {t('auth.login')}
          </Link>
        </div>
      </div>
    );
  }

  const hasCurrent = musicPlaylists.currentTrack !== null;
  const showMiniStrip = hasCurrent;
  const activeTab: Tab = clipPlaylist ? 'clips' : tab ?? (hasStreamPlaylists || (!musicPlaylists.playlists.length && !hasCurrent) ? 'streams' : 'music');
  const selectTab = (next: 'streams' | 'music') => {
    setTab(next);
    if (clipPlaylist) router.push('/playlist', { scroll: false });
  };

  return (
    <div className="ts-playlist">
      {showMiniStrip && musicPlaylists.currentTrack && (
        <MiniPlayerStrip track={musicPlaylists.currentTrack} />
      )}

      <div className="ts-playlist__tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'streams'}
          className={`ts-playlist__tab${activeTab === 'streams' ? ' is-active' : ''}`}
          onClick={() => selectTab('streams')}
        >
          {t('playlist.streamsTab')}
          <em>{streamItemCount}</em>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'music'}
          className={`ts-playlist__tab${activeTab === 'music' ? ' is-active' : ''}`}
          onClick={() => selectTab('music')}
        >
          {t('playlist.musicTab')}
          <em>{musicPlaylists.playlists.length}</em>
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'clips'}
          className={`ts-playlist__tab${activeTab === 'clips' ? ' is-active' : ''}`}
          onClick={() => router.push('/playlist?tab=clips', { scroll: false })}>
          {t('playlist.clipsTab')}
        </button>
      </div>

      {activeTab === 'clips' ? clipPlaylist : activeTab === 'streams' ? (
        <StreamPlaylists />
      ) : (
        <>
          <RecentlyPlayedRail items={recentlyPlayed} />
          <PlaylistDetail
            onAddToPlaylist={(track, anchor) => setPopoverState({ track, anchor })}
          />
        </>
      )}

      {popoverState && (
        <AddToPlaylistPopover
          track={popoverState.track}
          anchor={popoverState.anchor}
          onClose={() => setPopoverState(null)}
        />
      )}
    </div>
  );
}
