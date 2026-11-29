'use client';

import { useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useI18n } from '@/components/i18n-provider';
import { ClipCard } from '@/components/clips/clip-card';
import { ArchiveFilterBar } from '@/components/archive-filter-bar';
import { CLEAR_ARCHIVE_TIME, clearArchiveFilters, withArchiveFilter, type ArchiveFilterState } from '@/lib/streams/archive-filters';
import { buildClipHref, clipFavoritesToggleHref, CLIP_ARCHIVE_SPEC } from '@/lib/clips/filters';
import type { ClipCardRow, ClipTalentOption, UserClipState } from '@/lib/clips/queries';

interface Props {
  clips: ClipCardRow[];
  talents: ClipTalentOption[];
  userState: UserClipState | null;
  signedIn: boolean;
  activeLanguage: string;
  activeShorts: string;
  archive: ArchiveFilterState;
  currentYear: number;
  favoritesOnly?: boolean;
}

/**
 * Filter chrome + grid for /clips.
 *
 * Filters are URL state, resolved and applied on the server; the only genuine
 * client state here is the per-user blocklist (so a "hide this" click removes
 * the card immediately). Favorites mode and pagination live in
 * the server component as plain links — see page.tsx.
 */
export function ClipsClient({
  clips,
  talents,
  userState,
  signedIn,
  activeLanguage,
  activeShorts,
  archive,
  currentYear,
  favoritesOnly = false,
}: Props) {
  const { t } = useI18n();
  const router = useRouter();
  const [navPending, startNav] = useTransition();

  const [blockedClipIds, setBlockedClipIds] = useState(
    () => new Set(userState?.blockedClipIds ?? []),
  );
  const [blockedChannelIds, setBlockedChannelIds] = useState(
    () => new Set(userState?.blockedChannelIds ?? []),
  );
  const favoriteIds = useMemo(() => new Set(userState?.favoriteIds ?? []), [userState]);

  // Per-user hiding happens here, not in SQL, so the feed itself stays shared
  // and cacheable — see the header of lib/clips/queries.ts.
  const visible = useMemo(
    () =>
      clips.filter((c) => {
        if (blockedClipIds.has(c.id)) return false;
        if (blockedChannelIds.has(c.clipChannel.id)) return false;
        if (favoritesOnly && !favoriteIds.has(c.id)) return false;
        return true;
      }),
    [clips, blockedClipIds, blockedChannelIds, favoritesOnly, favoriteIds],
  );

  /**
   * Keep filter clicks as SOFT navigations.
   *
   * These stay real `<a href>` elements so cmd/middle-click and "copy link"
   * behave — but a plain left click must not trigger a full document load.
   * Without this, picking a member tears down and re-fetches the whole
   * document (fonts, JS, sidebar and all) just to change one query param.
   */
  const softNav = (e: React.MouseEvent, href: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    startNav(() => router.push(href, { scroll: false }));
  };

  const languageOptions = [
    { value: 'all', label: t('common.all') },
    { value: 'ja', label: '日本語' },
    { value: 'zh', label: '中文' },
    { value: 'en', label: 'English' },
    { value: 'ko', label: '한국어' },
  ];

  const shortsOptions = [
    { value: 'all', label: t('common.all') },
    { value: 'no', label: t('clips.shortsHide') },
    { value: 'only', label: t('clips.shortsOnly') },
  ];
  const options = { language: activeLanguage, shorts: activeShorts, favorites: favoritesOnly };
  const href = (state: ArchiveFilterState) => buildClipHref(state, options);
  const allTimeHref = href(withArchiveFilter(archive, CLEAR_ARCHIVE_TIME));
  const hasTime = Boolean(archive.range || archive.year || archive.from);
  const additionalFilters = [
    { id: 'language', label: t('clips.languageLabel'), value: activeLanguage, options: languageOptions, field: 'language' },
    { id: 'shorts', label: t('clips.shortsLabel'), value: activeShorts, options: shortsOptions, field: 'shorts' },
  ].map((filter) => ({
    id: filter.id, label: filter.label,
    value: filter.options.find((option) => option.value === filter.value)!.label,
    clearHref: filter.value === 'all' ? undefined : buildClipHref(withArchiveFilter(archive, {}), { ...options, [filter.field]: 'all' }),
    options: filter.options.map((option) => ({ label: option.label, selected: option.value === filter.value,
      href: buildClipHref(withArchiveFilter(archive, {}), { ...options, [filter.field]: option.value }) })),
  }));

  return (
    <>
      <ArchiveFilterBar
        basePath="/clips" state={archive} spec={CLIP_ARCHIVE_SPEC} buildHref={href}
        facets={{
          members: talents.map((talent) => ({ ...talent, country: null, count: 0 })),
          membersCounted: false,
          // Calendar choices, not a corpus aggregation. Counts stay omitted.
          years: Array.from({ length: Math.max(0, currentYear - 2018 + 1) }, (_, index) => ({ year: currentYear - index })),
        }}
        additionalFilters={additionalFilters}
        clearHref={buildClipHref(clearArchiveFilters(archive), { ...options, language: 'all', shorts: 'all' })}
        actions={signedIn && <>
          <button type="button" className={`ts-clips__favtoggle${favoritesOnly ? ' is-on' : ''}`}
            disabled={navPending}
            onClick={() => startNav(() => router.push(clipFavoritesToggleHref(archive, options), { scroll: false }))}
            aria-pressed={favoritesOnly}>{t('clips.favoritesOnly')}</button>
          <Link href="/playlist?tab=clips" prefetch={false} className="ts-clips__favtoggle">{t('playlist.favoriteClips')}</Link>
        </>}
      />

      {visible.length === 0 ? (
        <p className="ts-clips__empty">
          {favoritesOnly ? t('clips.emptyFavorites') : t('clips.empty')}
          {hasTime && <> · <Link href={allTimeHref} prefetch={false}
            onClick={(event) => softNav(event, allTimeHref)}>{t('clips.rangeAll')}</Link></>}
        </p>
      ) : (
        <div className="ts-clips__grid">
          {visible.map((clip) => (
            <ClipCard
              key={clip.id}
              clip={clip}
              signedIn={signedIn}
              favorited={favoriteIds.has(clip.id)}
              onFavoriteChanged={(favorited) => {
                if (favoritesOnly && !favorited) setBlockedClipIds((prev) => new Set(prev).add(clip.id));
              }}
              onBlocked={(c) => setBlockedClipIds((prev) => new Set(prev).add(c.id))}
              onChannelBlocked={(id) => setBlockedChannelIds((prev) => new Set(prev).add(id))}
            />
          ))}
        </div>
      )}
    </>
  );
}
