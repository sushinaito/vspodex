import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ConsolePageShell } from '@/components/console/page-shell';
import { Icon } from '@/components/console/icon';
import { getSession } from '@/lib/auth/session';
import { avatarAt, thumbAt } from '@/lib/img';
import { getSharedMusicPlaylistAction } from '@/lib/actions/playlists';
import { translate, type Locale } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { getRouteAlternates } from '@/lib/site-meta';
import { ImportSharedPlaylistButton } from './_import-button';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ token: string }>;
}): Promise<Metadata> {
  const { token } = await params;
  const locale = await getRequestLocale();
  return {
    title: translate(locale, 'playlist.title'),
    description: translate(locale, 'playlist.share'),
    alternates: getRouteAlternates(`/playlist/shared/${token}`),
    robots: { index: false, follow: false },
  };
}

export default async function SharedPlaylistPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [session, sharedResult] = await Promise.all([
    getSession(),
    getSharedMusicPlaylistAction(token),
  ]);
  if (!sharedResult.ok) notFound();
  const locale = await getRequestLocale(session);
  const t = tFor(locale);
  const playlist = sharedResult.data;
  const totalDur = playlist.items.reduce((sum, item) => sum + (item.durationSeconds ?? 0), 0);
  const ownerAvatar = avatarAt(playlist.owner.avatarUrl, 48);

  return (
    <ConsolePageShell
      active="playlist"
      crumb={[{ label: t('playlist.title') }, { label: t('playlist.share') }]}
      title={playlist.name}
      sub={`${t('music.trackCount', { count: playlist.items.length })} · ${playlist.owner.displayName}`}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      <div className="ts-shared-playlist">
        <header className="ts-shared-playlist__hero">
          <div className="ts-shared-playlist__collage" aria-hidden>
            {playlist.items.slice(0, 4).map((item) => {
              const thumb = thumbAt(item.thumbnailUrl, 'mq');
              return thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={item.id} src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
              ) : (
                <span key={item.id}>{item.channel.displayName.slice(0, 1)}</span>
              );
            })}
            {playlist.items.length === 0 && <Icon name="music" size={32} />}
          </div>
          <div className="ts-shared-playlist__meta">
            <div className="ts-shared-playlist__owner">
              {ownerAvatar ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={ownerAvatar} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
              ) : (
                <span>{playlist.owner.displayName.slice(0, 1)}</span>
              )}
              <span>{playlist.owner.displayName}</span>
            </div>
            <h2>{playlist.name}</h2>
            {playlist.description && <p>{playlist.description}</p>}
            <div className="ts-shared-playlist__stats">
              <span>{t('music.trackCount', { count: playlist.items.length })}</span>
              {totalDur > 0 && <span>{t('playlist.approxDuration', { duration: formatDuration(totalDur, locale) })}</span>}
              <span>{t('music.repeat', { mode: t(repeatLabelKey(playlist.repeatMode)) })}</span>
              <span>{t('music.shuffleState', { state: playlist.shuffleEnabled ? t('music.stateOn') : t('music.stateOff') })}</span>
            </div>
            {session?.profile ? (
              <ImportSharedPlaylistButton token={token} />
            ) : (
              <Link href={`/login?next=/playlist/shared/${token}`} className="ts-btn ts-btn--primary">
                {t('playlist.loginToImport')}
              </Link>
            )}
          </div>
        </header>

        <div className="ts-shared-playlist__list">
          {playlist.items.map((item, index) => {
            const thumb = thumbAt(item.thumbnailUrl, 'mq');
            // Every row plays on its own, so a signed-out visitor is never
            // left with only "Log in to import".
            const watchHref = `/watch/${item.platform}/${item.platformVideoId}`;
            return (
              <article key={item.id} className="ts-shared-playlist__row">
                <span>{index + 1}</span>
                <Link href={watchHref} prefetch={false} className="ts-shared-playlist__thumb" aria-hidden tabIndex={-1}>
                  {thumb ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
                  ) : (
                    <Icon name="music" size={14} />
                  )}
                </Link>
                <div>
                  <Link href={watchHref} prefetch={false} className="ts-shared-playlist__title">
                    <strong>{item.title}</strong>
                  </Link>
                  <Link href={`/channel/${item.channel.slug}`} prefetch={false}>{item.channel.displayName}</Link>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </ConsolePageShell>
  );
}

function formatDuration(seconds: number, locale: Locale): string {
  const mins = Math.round(seconds / 60);
  if (mins < 60) return translate(locale, 'stream.durationMinutes', { count: mins });
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0
    ? translate(locale, 'stream.durationHoursMinutes', { hours: h, minutes: m })
    : translate(locale, 'stream.durationHours', { hours: h });
}

function repeatLabelKey(mode: 'off' | 'all' | 'one') {
  switch (mode) {
    case 'all':
      return 'music.repeatAll';
    case 'one':
      return 'music.repeatOne';
    case 'off':
      return 'music.repeatOff';
  }
}
