import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { getSongDetail, listPerformancesForSong, type SongDetail, type SongPerformanceRow } from '@/lib/music/catalog-queries';
import { avatarAt, thumbAt } from '@/lib/img';
import { translate, type TranslationKey } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { AdminOnly } from '@/components/auth/admin-only';
import { getRouteAlternates, siteUrl } from '@/lib/site-meta';
import { externalWatchUrl } from '@/lib/platform-links';
import { tFor } from '@/lib/i18n-server';
import { isUuid } from '@/lib/utils';
import { ConsolePageShell } from '@/components/console/page-shell';
import { formatSongReleaseDate, songLanguageName, songReleaseDateIso } from '@/lib/music/song-format';


/**
 * Prerendered and served from the CDN. See app/[locale]/channels/page.tsx for
 * why `force-static` is declared rather than inferred. The admin edit link is
 * gated client-side (components/auth/admin-only.tsx) so this page never has to
 * read the session.
 */
// TEMP-UNCACHE (2026-08-25): serve per-request while the rolling 30-day
// ISR-write quota recovers (~2026-09-20). Revert this commit to re-enable.
export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ id: string; locale: string }>;
}

const songTypeLabelKey: Record<string, TranslationKey> = {
  cover: 'songs.typeCover',
  original: 'songs.typeOriginal',
  group_release: 'songs.typeGroupRelease',
};

const performanceTypeLabelKey: Record<string, TranslationKey> = {
  cover_video: 'songs.performanceCoverVideo',
  mv: 'songs.performanceMv',
  original: 'songs.performanceOriginal',
  studio_release: 'songs.performanceStudioRelease',
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { id } = await params;
  const locale = await localeFromParams(params);
  if (!isUuid(id)) return { title: translate(locale, 'songs.title') };
  const song = await getSongDetail(id);
  if (!song) return { title: translate(locale, 'songs.title') };
  return {
    title: translate(locale, 'songs.detailTitle', { title: song.canonicalTitle }),
    description: translate(locale, 'songs.detailDescription', { title: song.canonicalTitle }),
    alternates: getRouteAlternates(`/songs/${id}`),
  };
}

function buildSongJsonLd(song: SongDetail, performances: SongPerformanceRow[]): Record<string, unknown> {
  const pageUrl = siteUrl(`/songs/${song.id}`);
  const recordings = performances.map((p) => {
    const watchUrl = externalWatchUrl(p.platform, p.platformVideoId);
    const rec: Record<string, unknown> = {
      '@type': 'MusicRecording',
      name: p.titleRaw,
      url: watchUrl,
      thumbnailUrl: p.thumbnailUrl ?? undefined,
      byArtist: {
        '@type': 'MusicGroup',
        name: p.channel.displayName,
        url: siteUrl(`/channel/${p.channel.slug}`),
      },
      duration: p.durationSeconds ? `PT${p.durationSeconds}S` : undefined,
      datePublished: p.releasedAt ? songReleaseDateIso(p.releasedAt) : undefined,
    };
    return rec;
  });
  return {
    '@context': 'https://schema.org',
    '@type': 'MusicComposition',
    name: song.canonicalTitle,
    alternateName: song.romanizedTitle ?? undefined,
    url: pageUrl,
    composer: !song.isVspoOriginal && song.originalArtist ? song.originalArtist : undefined,
    inLanguage: song.language ?? undefined,
    datePublished: song.releaseYear ? String(song.releaseYear) : undefined,
    recordedAs: recordings.length > 0 ? recordings : undefined,
  };
}

export default async function SongDetailPage({ params }: PageProps) {
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const [song, performances] = await Promise.all([
    getSongDetail(id),
    listPerformancesForSong(id),
  ]);
  if (!song) notFound();
  const locale = await localeFromParams(params);
  const t = tFor(locale);
  const songTypeLabel = (type: string) => {
    const key = songTypeLabelKey[type];
    return key ? t(key) : type;
  };
  const performanceTypeLabel = (type: string) => {
    const key = performanceTypeLabelKey[type];
    return key ? t(key) : type;
  };

  const jsonLd = buildSongJsonLd(song, performances);

  return (
    <ConsolePageShell
      crumb={[
        { label: t('nav.explore'), href: '/' },
        { label: t('songs.title'), href: '/songs' },
        { label: song.canonicalTitle },
      ]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
    <div className="mx-auto max-w-5xl space-y-6">
      {/* JSON-LD MusicComposition wrapping each performance as a
          MusicRecording. Escape `<` so a song title or video title
          containing `</script>` can't break out of the inline script. */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
      />
      <Link
        href="/songs"
        className="inline-block text-sm text-[hsl(var(--muted-foreground))] hover:text-[var(--ts-accent-text)]"
      >
        ← {t('songs.backToList')}
      </Link>

      <header className="space-y-2 border-b border-[hsl(var(--border))] pb-4">
        <h1 className="font-display text-3xl font-semibold">{song.canonicalTitle}</h1>
        {song.romanizedTitle && (
          <p className="text-sm text-[hsl(var(--muted-foreground))]">{song.romanizedTitle}</p>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
          <span className="rounded bg-[hsl(var(--muted))] px-2 py-0.5 font-mono text-xs">
            {songTypeLabel(song.songType)}
          </span>
          {song.isVspoOriginal && (
            <span className="rounded bg-[var(--ts-accent-soft)] px-2 py-0.5 font-mono text-xs text-[var(--ts-accent-text)]">
              {t('songs.vspoOriginal')}
            </span>
          )}
          {!song.isVspoOriginal && song.originalArtist && <span>{t('songs.originalArtist', { artist: song.originalArtist })}</span>}
          {song.releaseYear && <span>· {song.releaseYear}</span>}
          {song.language && <span>· {songLanguageName(song.language, locale)}</span>}
        </div>
        {song.notes && (
          <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">{song.notes}</p>
        )}
        <AdminOnly>
          <Link
            href={`/admin/songs/${song.id}`}
            className="inline-block rounded-md border border-[hsl(var(--border))] px-3 py-1 text-sm hover:bg-[hsl(var(--muted))]"
          >
            {t('songs.editSong')}
          </Link>
        </AdminOnly>
      </header>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">
          {t('songs.performingMembers', { count: performances.length })}
        </h2>
        {performances.length === 0 ? (
          <p className="rounded-md border border-dashed border-[hsl(var(--border))] p-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
            {t('songs.noPerformances')}
          </p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {performances.map((p) => {
              const watchUrl = externalWatchUrl(p.platform, p.platformVideoId);
              const thumb = thumbAt(p.thumbnailUrl, 'mq');
              const avatar = avatarAt(p.channel.avatarUrl, 32);
              return (
                <li key={p.id}>
                  <article className="rounded-md border border-[hsl(var(--border))] p-3">
                    <a
                      href={watchUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block"
                    >
                      {thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={thumb}
                          alt=""
                          className="aspect-video w-full rounded object-cover"
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        <div className="aspect-video w-full rounded bg-[hsl(var(--muted))]" />
                      )}
                    </a>
                    <div className="mt-2 flex items-center gap-2">
                      {/* Every performance listed here is approved and active,
                          so the member's music page has at least this song. */}
                      <Link
                        href={`/music/artist/${p.channel.slug}`}
                        prefetch={false}
                        className="flex items-center gap-2 hover:text-[var(--ts-accent-text)]"
                      >
                        {avatar ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={avatar}
                            alt=""
                            className="h-8 w-8 rounded-full object-cover"
                            loading="lazy"
                            decoding="async"
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          <div className="h-8 w-8 rounded-full bg-[hsl(var(--muted))]" />
                        )}
                        <span className="text-sm font-medium">{p.channel.displayName}</span>
                      </Link>
                      <span className="ml-auto rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-xs text-[hsl(var(--muted-foreground))]">
                        {performanceTypeLabel(p.performanceType)}
                      </span>
                    </div>
                    <a
                      href={watchUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1 line-clamp-2 block text-xs text-[hsl(var(--muted-foreground))] hover:text-[var(--ts-accent-text)]"
                      title={p.titleRaw}
                    >
                      {p.titleRaw}
                    </a>
                    {p.releasedAt && (
                      <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                        <time dateTime={songReleaseDateIso(p.releasedAt)}>
                          {formatSongReleaseDate(p.releasedAt, locale)}
                        </time>
                      </p>
                    )}
                  </article>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
    </ConsolePageShell>
  );
}
