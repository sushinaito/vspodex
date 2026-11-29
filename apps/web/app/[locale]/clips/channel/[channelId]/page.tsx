import type { Metadata } from 'next';
import { CollectionPager } from '@/components/collection';
import { pageCount, readPage } from '@/lib/pagination';
import { notFound, redirect } from 'next/navigation';
import { getClipChannelProfile, listClipsForClipChannel, getUserClipState } from '@/lib/clips/queries';
import { getSession } from '@/lib/auth/session';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { translate } from '@/lib/i18n';
import { avatarAt } from '@/lib/img';
import { ClipChannelGrid } from './_grid';
import '../../clips.css';
import { decodeRouteParam } from '@/lib/route-params';

interface PageProps {
  params: Promise<{ channelId: string }>;
  searchParams: Promise<{ page?: string }>;
}

const PAGE_SIZE = 24;

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { channelId } = await params;
  const locale = await getRequestLocale();
  const profile = await getClipChannelProfile(decodeRouteParam(channelId));
  if (!profile) return {};
  const name = profile.displayName ?? translate(locale, 'clips.unknownClipper');
  return {
    title: name,
    description: translate(locale, 'clips.channelMetaDescription', { name }),
    // Third-party channels we aggregate — not pages we want ranking for.
    robots: { index: false, follow: true },
  };
}

export const dynamic = 'force-dynamic';

/**
 * A clip channel's own page.
 *
 * Mirrors a talent's channel page, minus everything stream-shaped: a clipper
 * has no live rail, no schedule and no curated playlists, only an archive of
 * uploads. Keyed on the `UC…` id because clip channels have no curated slug
 * and their display names are neither stable nor unique.
 */
export default async function ClipChannelPage({ params, searchParams }: PageProps) {
  const { channelId } = await params;
  const { page: pageParam } = await searchParams;
  const session = await getSession();
  const locale = await getRequestLocale(session);
  const t = tFor(locale);

  // decodeRouteParam, not bare decodeURIComponent: a malformed escape (`%zz`)
  // in a hand-typed URL must 404, not 500 the route.
  const profile = await getClipChannelProfile(decodeRouteParam(channelId));
  // Pending / rejected channels 404 rather than rendering an empty shell —
  // getClipChannelProfile already filters to approved.
  if (!profile) notFound();

  const pageHref = (n: number) => {
    const base = `/clips/channel/${encodeURIComponent(profile.platformChannelId)}`;
    return n > 1 ? `${base}?page=${n}` : base;
  };
  const lastPage = pageCount(profile.clipCount, PAGE_SIZE);
  const page = readPage(pageParam);
  if (page > lastPage) redirect(pageHref(lastPage));
  const [feed, userState] = await Promise.all([
    listClipsForClipChannel(profile.id, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
    session?.profile ? getUserClipState(session.profile.id) : Promise.resolve(null),
  ]);

  const name = profile.displayName ?? t('clips.unknownClipper');


  return (
    <section className="ts-clips">
      <header className="ts-clipch__head">
        {profile.avatarUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            className="ts-clipch__avatar"
            src={avatarAt(profile.avatarUrl, 160) ?? undefined}
            alt=""
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="ts-clipch__avatar ts-clipch__avatar--empty" aria-hidden>
            {name.slice(0, 1)}
          </span>
        )}
        <div className="ts-clipch__meta">
          <h1 className="ts-clips__title">{name}</h1>
          <p className="ts-clipch__sub">
            {t('clips.channelClips', { count: profile.clipCount })}
            {profile.licenseNumber && <> · {t('clips.licenseNumber', { number: profile.licenseNumber })}</>}
          </p>
          <a
            className="ts-clipch__external"
            href={`https://www.youtube.com/channel/${encodeURIComponent(profile.platformChannelId)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('watch.externalOnPlatform', { platform: 'YouTube' })}
          </a>
        </div>
      </header>

      {feed.clips.length === 0 ? (
        <p className="ts-clips__empty">{t('clips.empty')}</p>
      ) : (
        <ClipChannelGrid
          clips={feed.clips}
          signedIn={Boolean(session?.profile)}
          favoriteIds={userState?.favoriteIds ?? []}
          blockedClipIds={userState?.blockedClipIds ?? []}
        />
      )}

      <CollectionPager
        mode="pages"
        ariaLabel={t('clips.pagination')}
        page={page}
        lastPage={lastPage}
        pageHref={pageHref}
        total={profile.clipCount}
        pageSize={PAGE_SIZE}
        locale={locale}
        prevLabel={t('pager.prev')}
        nextLabel={t('pager.next')}
        jumpLabel={t('pager.jump')}
        jumpAria={t('pager.jumpAria')}
        jumpGo={t('pager.jumpGo')}
        gapLabel={t('pager.gap')}
        pageAria={(n) => t('pager.pageAria', { page: n })}
        rangeLabel={(from, to, total) => t('pager.range', { from, to, total })}
      />
    </section>
  );
}
