'use client';

import Link from 'next/link';
import { useTransition } from 'react';
import { captureUsage } from '@/lib/usage/client';
import { useUsageExposure } from '@/lib/usage/exposure';
import { useFavorites } from '@/components/auth/favorites-provider';
import { useI18n } from '@/components/i18n-provider';
import { toggleFavoriteAction } from '@/lib/actions/favorites';

interface Props {
  channelId: string;
  /** Path to return to after signing in, for the signed-out variant. */
  loginNext: string;
}

/**
 * Follow state comes from the shared client-side favourites set rather than a
 * server-rendered prop, so the page holding this button renders identically for
 * every visitor and can be served from the CDN. See
 * components/auth/favorites-provider.tsx.
 */
export function FavoriteButton({ channelId, loginNext }: Props) {
  const { t } = useI18n();
  const { favoriteIds, canFavorite, isAnonymous, ready, setFavorited } = useFavorites();
  const isFav = favoriteIds.has(channelId);
  const [pending, start] = useTransition();
  useUsageExposure('favorites', !isAnonymous && canFavorite && ready && !isFav);

  // Outside <FavoritesProvider>, fall back to the sign-in link.
  if (!canFavorite) {
    return (
      // nofollow keeps crawlers off the per-page /login?next= variants; see
      // the notes drawer's sign-in link and robots.ts.
      <Link
        href={`/login?next=${encodeURIComponent(loginNext)}`}
        prefetch={false}
        rel="nofollow"
        className="ts-fav"
        data-on="false"
        aria-label={t('channels.loginToFollowAria')}
        title={t('channels.loginToFollow')}
      >
        <span className="ts-fav__icon" aria-hidden>☆</span>
        <span>{t('channels.loginToFollow')}</span>
      </Link>
    );
  }

  // Inert until the followed set is known. A click from an unknown set would
  // have to guess, and the wrong guess unfollows. Signed-out visitors toggle
  // localStorage (`ts-anon-follows`) directly with zero server calls; signed-in
  // visitors send the intent to the server action.
  return (
    <button
      type="button"
      disabled={pending || !ready}
      aria-busy={!ready || undefined}
      data-on={isFav ? 'true' : 'false'}
      data-local={isAnonymous ? 'true' : undefined}
      className="ts-fav"
      onClick={() => {
        if (isAnonymous) {
          setFavorited(channelId, !isFav);
          return;
        }
        start(async () => {
          const trackUsage = captureUsage();
          if (!isFav) trackUsage('favorites', 'attempted');
          try {
            const next = await toggleFavoriteAction(channelId, isFav ? 'unfollow' : 'follow');
            setFavorited(channelId, next.favorited);
            if (next.favorited) trackUsage('favorites');
          } catch (error) {
            if (!isFav) trackUsage('favorites', 'failed');
            throw error;
          }
        });
      }}
    >
      <span className="ts-fav__icon" aria-hidden>{isFav ? '★' : '☆'}</span>
      <span>{isFav ? t('channels.following') : t('channels.follow')}</span>
    </button>
  );
}
