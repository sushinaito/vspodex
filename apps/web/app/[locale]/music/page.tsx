import type { Metadata } from 'next';
import { ConsolePageShell } from '@/components/console/page-shell';
import { getSession } from '@/lib/auth/session';
import {
  getUserMusicPreference,
  listMusicTracksForPicker,
} from '@/lib/music/queries';
import {
  ANON_MUSIC_PICKER_USER_ID,
  defaultLocalMusicPreference,
} from '@/lib/music/local-pref';
import { tFor } from '@/lib/i18n-server';
import { localeFromParams } from '@/lib/i18n-route';
import { translate } from '@/lib/i18n';
import {
  SITE_NAME,
  getEntryOpenGraph,
  getRouteAlternates,
  getSocialImagePath,
} from '@/lib/site-meta';
import { MusicPickerClient } from './_music-picker-client';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const locale = await localeFromParams(params);
  const title = translate(locale, 'nav.music');
  const description = translate(locale, 'music.pageMetaDescription');
  const alternates = getRouteAlternates('/music', locale);
  const fullTitle = `${title} ｜ ${SITE_NAME}`;
  return {
    title,
    description,
    alternates,
    openGraph: getEntryOpenGraph(locale, { title: fullTitle, description, url: alternates.canonical }),
    twitter: {
      card: 'summary_large_image',
      title: fullTitle,
      description,
      images: [getSocialImagePath(locale)],
    },
  };
}

export default async function MusicPage({ params }: Props) {
  const session = await getSession();
  const isAnonymous = !session?.profile;

  // Independent reads after identity is known. Do not move this Promise.all
  // into a cachedQuery callback or share viewer-specific favorites publicly.
  const [locale, tracks, preference] = await Promise.all([
    localeFromParams(params),
    listMusicTracksForPicker(session?.profile?.id ?? ANON_MUSIC_PICKER_USER_ID),
    session?.profile
      ? getUserMusicPreference(session.profile.id)
      : { ...defaultLocalMusicPreference(), performanceId: null, track: null },
  ]);
  const t = tFor(locale);
  const shuffleSeed = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  return (
    <ConsolePageShell
      active="music"
      crumb={[{ label: t('nav.explore') }, { label: t('nav.music') }]}
      title={t('nav.music')}
      sub={t('music.pageSub')}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      {isAnonymous && (
        <p className="ts-music-dev-note">
          {t('music.anonNote')}
        </p>
      )}
      <MusicPickerClient
        tracks={tracks}
        preference={preference}
        shuffleSeed={shuffleSeed}
        localOnly={isAnonymous}
        canSavePlaylists={!isAnonymous}
      />
    </ConsolePageShell>
  );
}
