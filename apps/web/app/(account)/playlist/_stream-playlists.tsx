'use client';

import { useEffect, useState } from 'react';
import { usePlaylist } from '@/components/console/queue-provider';
import { useI18n } from '@/components/i18n-provider';
import { listStreamPlaylistAction } from '@/lib/actions/playlists';
import type { PlaylistStream, StreamPlaylistSummary } from '@/lib/playlists/types';
import { StreamPlaylistItems } from './_stream-playlist-items';
import './stream-playlists.css';

export function StreamPlaylists() {
  const { t } = useI18n();
  const { playlist, playlists, remove, reorder, clear } = usePlaylist();
  const [selectedId, setSelectedId] = useState<string | null>(() => (
    playlist.length === 0
      ? (playlists.find((p) => !p.isDefault && p.streamIds.length > 0) ?? playlists.find((p) => !p.isDefault))?.id ?? null
      : null
  ));
  const selected = playlists.find((p) => p.id === selectedId) ?? playlists.find((p) => p.isDefault);

  return (
    <div className="ts-stream-playlists">
      <label className="ts-stream-playlists__select">
        <span>{t('music.yourPlaylists')}</span>
        <select
          value={selected?.id ?? ''}
          onChange={(event) => setSelectedId(event.target.value)}
        >
          {playlists.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.isDefault ? playlist.length : p.streamIds.length})
            </option>
          ))}
        </select>
      </label>
      {selected && !selected.isDefault ? (
        <CustomStreamPlaylist key={selected.id} summary={selected} />
      ) : (
        <StreamPlaylistItems playlist={playlist} remove={remove} reorder={reorder} clear={clear} />
      )}
    </div>
  );
}

function CustomStreamPlaylist({ summary }: { summary: StreamPlaylistSummary }) {
  const { t } = useI18n();
  const { removeFromPlaylistById, reorder, clear } = usePlaylist();
  const [result, setResult] = useState<{
    key: string;
    items: PlaylistStream[];
    failed: boolean;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Reorders reuse the loaded metadata. Membership changes get an authoritative
  // read; metadata is never fetched globally, prefetched, or polled.
  const membership = [...summary.streamIds].sort().join(',');
  const key = `${summary.id}:${membership}:${attempt}`;

  useEffect(() => {
    if (!membership) return;
    let cancelled = false;
    void listStreamPlaylistAction(summary.id)
      .then((response) => {
        if (cancelled) return;
        setResult({ key, items: response.ok ? response.data : [], failed: !response.ok });
      })
      .catch(() => {
        if (!cancelled) setResult({ key, items: [], failed: true });
      });
    return () => { cancelled = true; };
  }, [summary.id, membership, key]);

  if (membership && result?.key !== key) {
    return <div className="ts-playlist__skeleton" aria-busy="true" aria-label={t('common.loading')} />;
  }
  if (membership && result?.failed) {
    return (
      <div className="ts-playlist-section__empty" role="alert">
        <span>{t('playlist.loadError')}</span>
        <button type="button" className="ts-btn ts-btn--ghost" onClick={() => setAttempt((n) => n + 1)}>
          {t('errorBoundary.tryAgain')}
        </button>
      </div>
    );
  }

  const itemsById = new Map(result?.items.map((item) => [item.id, item]));
  const items = summary.streamIds.flatMap((id) => {
    const item = itemsById.get(id);
    return item ? [item] : [];
  });
  return (
    <StreamPlaylistItems
      playlist={items}
      remove={(id) => removeFromPlaylistById(summary.id, id)}
      reorder={(sourceId, targetId) => reorder(sourceId, targetId, summary.id)}
      clear={() => clear(summary.id)}
    />
  );
}
