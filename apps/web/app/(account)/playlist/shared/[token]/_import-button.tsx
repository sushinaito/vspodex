'use client';

import { useState } from 'react';
import Link from 'next/link';
import { importSharedMusicPlaylistAction } from '@/lib/actions/playlists';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { actionErrorText } from '@/lib/action-error';

export function ImportSharedPlaylistButton({ token }: { token: string }) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ playlistId: string; imported: number; skipped: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function importPlaylist() {
    setPending(true);
    setError(null);
    try {
      const response = await importSharedMusicPlaylistAction(token);
      if (!response.ok) {
        setError(actionErrorText(t, response.error));
        return;
      }
      setResult({
        playlistId: response.data.playlistId,
        imported: response.data.imported,
        skipped: response.data.skipped,
      });
    } catch {
      // A thrown action (network, expired session) used to leave the button
      // disabled forever with no message.
      setError(t('playlist.importError'));
    } finally {
      setPending(false);
    }
  }

  if (result) {
    return (
      <div className="ts-shared-playlist__imported">
        <span>{t('music.importedSummary', { imported: result.imported, skipped: result.skipped })}</span>
        <Link href="/playlist" className="ts-btn ts-btn--primary">
          <Icon name="list" size={11} /> {t('playlist.open')}
        </Link>
      </div>
    );
  }

  return (
    <div className="ts-shared-playlist__imported">
      <button
        type="button"
        className="ts-btn ts-btn--primary"
        onClick={importPlaylist}
        disabled={pending}
      >
        <Icon name="plus" size={11} /> {t('playlist.importToMine')}
      </button>
      {error && <span className="ts-playlist-tool__error" role="alert">{error}</span>}
    </div>
  );
}
