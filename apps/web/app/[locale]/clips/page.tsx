import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { readPage, pageCount } from '@/lib/pagination';
import { CollectionPager } from '@/components/collection';
import { ConsolePageShell } from '@/components/console/page-shell';
import { listClips, listFavoriteClips, listTalentsWithClips, getUserClipState } from '@/lib/clips/queries';
import {
  languageParamToFilter,
  normalizeShortsParam,
  resolveLanguageParam,
  shortsParamToFilter,
  parseClipArchiveFilters,
  buildClipHref,
  type ClipRangeParam,
} from '@/lib/clips/filters';
import { getSession } from '@/lib/auth/session';
import { withArchiveFilter } from '@/lib/streams/archive-filters';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { translate } from '@/lib/i18n';
import { getRouteAlternates } from '@/lib/site-meta';
import { ClipsClient } from './_clips-client';
import './clips.css';

interface PageProps {
  searchParams: Promise<Record<string, string | undefined>>;
}

/** Page length of the clips grid. */
const PAGE_SIZE = 24;

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return {
    title: translate(locale, 'clips.title'),
    description: translate(locale, 'clips.metaDescription'),
    alternates: getRouteAlternates('/clips'),
  };
}

export const dynamic = 'force-dynamic';

export default async function ClipsPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const session = await getSession();
  const favoritesOnly = params.favorites === '1';
  if (favoritesOnly && !session?.profile) {
    const next = new URLSearchParams();
    for (const key of ['lang', 'shorts', 'talent', 'member', 'page', 'favorites', 'range', 'year', 'from', 'to'] as const) {
      if (typeof params[key] === 'string') next.set(key, params[key]);
    }
    redirect(`/login?next=${encodeURIComponent(`/clips?${next}`)}`);
  }
  const locale = await getRequestLocale(session);
  const t = tFor(locale);

  // Absent `lang` means "not chosen" → fall back to the viewer's own locale.
  const langParam = resolveLanguageParam(params.lang ?? (favoritesOnly ? 'all' : undefined), locale);
  const shortsParam = normalizeShortsParam(params.shorts);
  const archive = parseClipArchiveFilters(params);
  const timeAndMembers = {
    range: (archive.range ?? 'all') as ClipRangeParam,
    year: archive.year, from: archive.from, to: archive.to, talentSlugs: archive.members,
  };
  const page = readPage(params.page);
  const offset = (page - 1) * PAGE_SIZE;

  // Member slugs go directly to the SQL EXISTS; no separate UUID lookup or
  // full-catalogue facet count on the rendering path.
  // `feed` alone is reassignable — the auto-widen below may replace it.
  const [initialFeed, talents, userState] = await Promise.all([
    favoritesOnly ? listFavoriteClips(session!.profile!.id, {
      languages: languageParamToFilter(langParam), shorts: shortsParamToFilter(shortsParam), ...timeAndMembers,
    }, page) : listClips(
      {
        languages: languageParamToFilter(langParam),
        shorts: shortsParamToFilter(shortsParam),
        ...timeAndMembers,
      },
      { limit: PAGE_SIZE, offset },
    ),
    listTalentsWithClips(),
    session?.profile && !favoritesOnly ? getUserClipState(session.profile.id) : Promise.resolve(null),
  ]);

  // Auto-widen: the locale default is a helpful guess, not a user's choice, so
  // it must never strand someone on an empty page. An English speaker whose
  // clip pool is entirely Japanese should see the Japanese clips, not "no
  // results". Only fires when `lang` was ABSENT from the URL — an explicit
  // choice is always honoured, empty result included.
  let effectiveLang = langParam;
  let feed = initialFeed;
  if (!favoritesOnly && params.lang == null && feed.total === 0 && langParam !== 'all') {
    effectiveLang = 'all';
    feed = await listClips(
      {
        languages: languageParamToFilter('all'),
        shorts: shortsParamToFilter(shortsParam),
        ...timeAndMembers,
      },
      { limit: PAGE_SIZE, offset },
    );
  }

  const hrefFor = (next: { page: number }) => buildClipHref(withArchiveFilter(archive, next), {
    language: effectiveLang, shorts: shortsParam, favorites: favoritesOnly,
  });

  if (page > pageCount(feed.total, PAGE_SIZE)) redirect(hrefFor({ page: pageCount(feed.total, PAGE_SIZE) }));

  return (
    <ConsolePageShell
      active="clips"
      className="ts-clips"
      title={t('clips.title')}
      crumb={[
        { label: t('nav.explore'), href: '/' },
        { label: t('clips.title') },
      ]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      <ClipsClient
        key={hrefFor({ page })}
        clips={feed.clips}
        talents={talents}
        userState={favoritesOnly ? { favoriteIds: feed.clips.map((clip) => clip.id), blockedClipIds: [], blockedChannelIds: [] } : userState}
        favoritesOnly={favoritesOnly}
        signedIn={Boolean(session?.profile)}
        activeLanguage={effectiveLang}
        activeShorts={shortsParam}
        archive={archive}
        currentYear={new Date().getUTCFullYear()}
      />

      <CollectionPager
        mode="pages"
        ariaLabel={t('clips.pagination')}
        page={page}
        lastPage={pageCount(feed.total, PAGE_SIZE)}
        total={feed.total}
        pageSize={PAGE_SIZE}
        pageHref={(n) => hrefFor({ page: n })}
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
    </ConsolePageShell>
  );
}
