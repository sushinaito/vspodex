'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/components/i18n-provider';
import { Icon } from '@/components/console/icon';
import { moveFavoriteClipAction, removeFavoriteClipAction } from '@/lib/actions/clips';
import type { ClipCardRow } from '@/lib/clips/queries';
import { thumbAt } from '@/lib/img';

export function FavoriteClipsPlaylist({ clips, total, page }: { clips: ClipCardRow[]; total: number; page: number }) {
  const { t } = useI18n();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState(false);
  const change = (action: () => Promise<void>) => {
    setError(false);
    startTransition(async () => {
      try { await action(); router.refresh(); }
      catch { setError(true); }
    });
  };
  return (
    <section className="ts-playlist-section" aria-busy={pending}>
      <div className="ts-playlist__toolbar">
        <h2>{t('playlist.favoriteClips')} <small>({total})</small></h2>
        {page === 1 && clips[0] && <Link className="ts-btn ts-btn--primary" prefetch={false}
          href={`/watch/youtube/${clips[0].platformVideoId}`}><Icon name="play" size={11} /> {t('playlist.playFirst')}</Link>}
      </div>
      <p className="ts-clip-playlist__description">{t('playlist.favoriteClipsDescription')}</p>
      {error && <p role="alert">{t('playlist.clipSaveError')}</p>}
      {clips.length === 0 ? <div className="ts-playlist-section__empty">
        <span>{t('clips.emptyFavorites')}</span>
        <Link className="ts-btn ts-btn--ghost" href="/clips" prefetch={false}>{t('clips.title')}</Link>
      </div> : <div className="ts-playlist__list">
        {clips.map((clip, index) => {
          const href = `/watch/youtube/${clip.platformVideoId}`;
          const thumb = thumbAt(clip.thumbnailUrl, 'mq');
          const position = (page - 1) * 24 + index;
          return <article key={clip.id} className="ts-playlist__item">
            <Link href={href} prefetch={false} className="ts-playlist__thumb" aria-label={clip.title}>
              {thumb ? /* eslint-disable-next-line @next/next/no-img-element */
                <img src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
                : <span className="ts-playlist__thumb-empty" aria-hidden><Icon name="play" size={20} /></span>}
            </Link>
            <div className="ts-playlist__main">
              <span className="ts-playlist__index">{position + 1}</span>
              <Link href={href} prefetch={false} className="ts-playlist__title">{clip.title}</Link>
              <Link href={`/clips/channel/${encodeURIComponent(clip.clipChannel.platformChannelId)}`} prefetch={false} className="ts-playlist__channel">
                {clip.clipChannel.displayName ?? clip.clipChannel.platformChannelId}
              </Link>
            </div>
            <div className="ts-playlist__item-actions">
              <button type="button" className="ts-iconbtn" disabled={pending || position === 0}
                aria-label={t('playlist.clipMoveUp', { title: clip.title })}
                onClick={() => change(() => moveFavoriteClipAction(clip.id, 'up'))}>↑</button>
              <button type="button" className="ts-iconbtn" disabled={pending || position === total - 1}
                aria-label={t('playlist.clipMoveDown', { title: clip.title })}
                onClick={() => change(() => moveFavoriteClipAction(clip.id, 'down'))}>↓</button>
              <button type="button" className="ts-iconbtn" disabled={pending}
                aria-label={t('playlist.clipRemove', { title: clip.title })}
                onClick={() => change(() => removeFavoriteClipAction(clip.id))}><Icon name="x" size={12} /></button>
            </div>
          </article>;
        })}
      </div>}
    </section>
  );
}
