'use client';

import { useEffect, useState } from 'react';
import { ClipFilterSelect } from '@/components/clips/clip-filter-select';
import { useI18n } from '@/components/i18n-provider';
import {
  CLIP_LANGUAGE_PARAMS,
  CLIP_SHORTS_PARAMS,
  clipMatchesLanguage,
  clipMatchesShorts,
  normalizeLanguageParam,
  normalizeShortsParam,
  type ClipLanguageParam,
} from '@/lib/clips/filters';
import type { ClipCardRow } from '@/lib/clips/queries';
import { ClipsGrid, useClipBlocklist } from './_clips-grid';
import {
  readWatchClipFilter,
  writeWatchClipFilter,
  type WatchClipFilter,
} from './_clip-filter-pref';

const LANGUAGE_LABELS: Record<Exclude<ClipLanguageParam, 'all'>, string> = {
  ja: '日本語',
  zh: '中文',
  en: 'English',
  ko: '한국어',
};

interface Props {
  clips: ClipCardRow[];
  signedIn: boolean;
  favoriteIds: string[];
  blockedClipIds: string[];
  blockedChannelIds: string[];
  /** Locale default, already widened to `all` when it would match nothing. */
  initialLanguage: ClipLanguageParam;
}

/**
 * The watch page's clips panel: heading, language/Shorts control, grid.
 *
 * The control filters rows already in the browser rather than changing a
 * query param, because a soft navigation on /watch re-renders the page tree
 * and replaces the player iframe — pausing whatever the viewer is watching to
 * hide a few Shorts is not a trade worth making. The whole clip pool for the
 * stream is fetched unfiltered for the same reason.
 */
export function WatchClipsPanel({
  clips,
  signedIn,
  favoriteIds,
  blockedClipIds,
  blockedChannelIds,
  initialLanguage,
}: Props) {
  const [{ language, shorts }, setFilter] = useState<WatchClipFilter>({
    language: initialLanguage,
    shorts: 'all',
  });
  const { visible: unblocked, blockClip, blockChannel } = useClipBlocklist(
    clips,
    blockedClipIds,
    blockedChannelIds,
  );
  const { t } = useI18n();

  // A stored choice is the viewer's own, so it outranks the locale default —
  // but it can only be read after mount, hence an effect rather than a lazy
  // initialiser: touching localStorage during render would make the server
  // and client markup disagree. Same shape as ThemeToggle, and the reason
  // `react-hooks/set-state-in-effect` is a warning in this repo.
  useEffect(() => {
    const stored = readWatchClipFilter();
    setFilter((current) => ({
      language: stored.language ?? current.language,
      shorts: stored.shorts ?? current.shorts,
    }));
  }, []);

  // Nothing survived the blocklist: no panel at all, since the filter would
  // have nothing to offer. An empty FILTER result is different — the panel
  // stays so the viewer can widen it again.
  if (unblocked.length === 0) return null;

  const visible = unblocked.filter(
    (c) => clipMatchesLanguage(c.language, language) && clipMatchesShorts(c.isShort, shorts),
  );

  // Counts answer "how many would I get if I picked this?", which is the
  // question the header's bare clip count only half-answered.
  const languageOptions = [
    { value: 'all' as string, label: t('common.all'), count: unblocked.length },
    ...CLIP_LANGUAGE_PARAMS.filter((param) => param !== 'all').map((param) => ({
      value: param as string,
      label: LANGUAGE_LABELS[param as Exclude<ClipLanguageParam, 'all'>],
      count: unblocked.filter((c) => clipMatchesLanguage(c.language, param)).length,
    })),
    // One stream's clips rarely span four languages, and a row reading "0" is
    // a dead end. The active value always survives the cull, or the trigger
    // would summarise a choice the menu no longer offers.
  ].filter((opt) => opt.value === 'all' || opt.count > 0 || opt.value === language);

  const shortsOptions = CLIP_SHORTS_PARAMS.map((param) => ({
    value: param as string,
    label:
      param === 'all'
        ? t('common.all')
        : param === 'no'
          ? t('clips.shortsHide')
          : t('clips.shortsOnly'),
    count: unblocked.filter((c) => clipMatchesShorts(c.isShort, param)).length,
  }));

  const choose = (next: Partial<WatchClipFilter>) => {
    const chosen = { language: next.language ?? language, shorts: next.shorts ?? shorts };
    setFilter(chosen);
    writeWatchClipFilter(chosen);
  };

  return (
    <section className="ts-watch-clips" aria-label={t('clips.watchTitle')}>
      <div className="ts-watch-clips__head">
        <h2 className="ts-watch-clips__title">{t('clips.watchTitle')}</h2>
        <ClipFilterSelect
          ariaLabel={t('clips.filtersAria')}
          groups={[
            {
              key: 'lang',
              label: t('clips.languageLabel'),
              options: languageOptions,
              value: language,
              defaultValue: 'all',
              onSelect: (v) => choose({ language: normalizeLanguageParam(v) }),
            },
            {
              key: 'shorts',
              label: t('clips.shortsLabel'),
              options: shortsOptions,
              value: shorts,
              defaultValue: 'all',
              onSelect: (v) => choose({ shorts: normalizeShortsParam(v) }),
            },
          ]}
        />
      </div>

      {visible.length === 0 ? (
        <p className="ts-watch-clips__empty">{t('clips.empty')}</p>
      ) : (
        <ClipsGrid
          // Remount on every filter change so "Show more" starts collapsed —
          // an expanded run belongs to the list the viewer just left.
          key={`${language}:${shorts}`}
          clips={visible}
          signedIn={signedIn}
          favoriteIds={favoriteIds}
          onBlocked={blockClip}
          onChannelBlocked={blockChannel}
        />
      )}
    </section>
  );
}
