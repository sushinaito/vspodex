import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ConsolePageShell } from '@/components/console/page-shell';
import { translate } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { getSession } from '@/lib/auth/session';
import { getUserMusicPreference, listMusicTracksByChannelSlug } from '@/lib/music/queries';
import { defaultLocalMusicPreference } from '@/lib/music/local-pref';
import { getChannelBySlug } from '@/lib/streams/queries';
import {
  SITE_NAME,
  SOCIAL_IMAGE_SIZE,
  getSiteSocialAlt,
  getSocialImagePath,
} from '@/lib/site-meta';
import { ArtistPageClient } from './_artist-client';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) return {};
  const locale = await getRequestLocale();
  const title = translate(locale, 'music.artistMetaTitle', { name: ch.displayName });
  const description = translate(locale, 'music.artistMetaDescription', { name: ch.displayName });
  const socialImage = getSocialImagePath(locale);
  return {
    title,
    description,
    openGraph: {
      title: `${title} ｜ ${SITE_NAME}`,
      description,
      url: `/music/artist/${slug}`,
      type: 'website',
      images: [{ url: socialImage, ...SOCIAL_IMAGE_SIZE, alt: getSiteSocialAlt(locale) }],
    },
    twitter: {
      card: 'summary_large_image',
      title: `${title} ｜ ${SITE_NAME}`,
      description,
      images: [socialImage],
    },
  };
}

export default async function MusicArtistPage({ params }: PageProps) {
  const { slug } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) notFound();
  const session = await getSession();
  const locale = await getRequestLocale(session);
  const t = tFor(locale);
  const tracks = await listMusicTracksByChannelSlug(slug);
  const isAnonymous = !session?.profile;
  const musicPreference = session?.profile
    ? await getUserMusicPreference(session.profile.id)
    : defaultLocalMusicPreference();

  return (
    <ConsolePageShell
      active="music"
      crumb={[
        { label: t('nav.explore') },
        { label: t('nav.music'), href: '/music' },
        { label: ch.displayName },
      ]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      {isAnonymous && (
        <p className="ts-music-dev-note">
          {t('music.anonNote')}
        </p>
      )}
      <ArtistPageClient
        channel={{
          slug: ch.slug,
          displayName: ch.displayName,
          avatarUrl: ch.avatarUrl,
          accentColor: ch.accentColor,
        }}
        tracks={tracks}
        isAnonymous={isAnonymous}
        canSavePlaylists={!isAnonymous}
        musicPreference={{
          performanceId: musicPreference.performanceId,
          autoplayEnabled: musicPreference.autoplayEnabled,
          volume: musicPreference.volume,
        }}
      />
    </ConsolePageShell>
  );
}
