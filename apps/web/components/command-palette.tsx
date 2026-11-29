'use client';

import { useRouter } from 'next/navigation';
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { GlassBackdrop } from '@/components/glass-backdrop';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt } from '@/lib/img';
import {
  loadCategoryIndex,
  searchCategoryIndex,
  type CategoryHit,
} from '@/lib/search/category-index';
import {
  loadSongIndex,
  searchSongIndex,
  type SongIndexEntry,
} from '@/lib/search/song-index';
import { categoryHref, localizedCategoryLabel } from '@/lib/streams/categories';
import { createQueryCache, useDebouncedJsonQuery } from '@/lib/client-query';
import { shouldFetchTypeahead } from '@/lib/search/typeahead-min';

interface ChannelHit {
  slug: string;
  displayName: string;
  avatarUrl: string | null;
}

interface StreamHit {
  id: string;
  platform: string;
  videoId: string;
  title: string;
  channelDisplayName: string;
}

type Item =
  | { kind: 'page'; href: string; label: string; icon: string }
  | { kind: 'channel'; href: string; data: ChannelHit }
  | { kind: 'category'; href: string; data: CategoryHit }
  | { kind: 'song'; href: string; data: SongIndexEntry }
  | { kind: 'stream'; href: string; data: StreamHit };

const CATEGORY_LIMIT = 4;
const SONG_LIMIT = 4;

interface PageEntry {
  href: string;
  /** Locale-agnostic keywords (English) so page names match even when
   *  the locale label is in another script — power-users tend to type the
   *  English page name regardless of UI language. */
  keywords: string[];
  /** Localised label shown in the row. */
  label: string;
  icon: string;
}

// Each non-empty fetch is a D1 search; wait for typing to pause.
const DEBOUNCE_MS = 250;

// In-memory result cache keyed by trimmed query (shared machinery in
// lib/client-query) so retyping a recent query is free across open/close
// cycles of the palette.
type ApiResult = { channels: ChannelHit[]; streams: StreamHit[] };
const EMPTY_RESULT: ApiResult = { channels: [], streams: [] };
const resultCache = createQueryCache<ApiResult>(32);

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Cmd-K command palette. Self-contained: render whenever `open` is true and
 * we mount + initialise; when `open` is false we render nothing so unmount
 * automatically clears focus, input state, and any in-flight fetch.
 */
export function CommandPalette({ open, onClose }: CommandPaletteProps) {
  if (!open) return null;
  return <CommandPaletteInner onClose={onClose} />;
}

function CommandPaletteInner({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const router = useRouter();
  const dialogTitleId = useId();
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const [value, setValue] = useState('');
  const deferred = useDeferredValue(value);
  const trimmed = deferred.trim();

  // Server fetch — debounced, aborts when the query changes or the palette
  // closes (unmount), cached across re-opens. Shared seam: lib/client-query.
  //
  // Deliberately unconditional, including at `trimmed === ''`: the route has a
  // dedicated empty-query branch returning the 5 most-recent-live streams so a
  // cold Cmd-K shows something besides the static Pages list. Gating this on
  // `trimmed` makes that branch unreachable.
  // A single Latin character is not sent (lib/search/typeahead-min.ts); it
  // keeps the empty-query recent-live list instead.
  const sent = shouldFetchTypeahead(trimmed) ? trimmed : '';
  const { data } = useDebouncedJsonQuery<ApiResult>({
    key: sent,
    href: `/api/command-palette/search?q=${encodeURIComponent(sent)}`,
    fallback: EMPTY_RESULT,
    cache: resultCache,
    debounceMs: DEBOUNCE_MS,
  });
  const results = data ?? EMPTY_RESULT;
  const [categories, setCategories] = useState<CategoryHit[]>([]);
  const [songs, setSongs] = useState<SongIndexEntry[]>([]);
  const [active, setActive] = useState(0);

  // Static page registry — kept here (not pulled from a shared module) so
  // this component is single-file ownership. Keywords lowercased once at
  // module load via the inner computation; localised label re-renders when
  // the locale changes.
  const pages = useMemo<PageEntry[]>(
    () => [
      { href: '/', keywords: ['home', 'live'], label: t('nav.live'), icon: 'home' },
      { href: '/streams/upcoming', keywords: ['upcoming', 'schedule'], label: t('nav.upcoming'), icon: 'calendar' },
      { href: '/streams', keywords: ['streams', 'archive', 'past'], label: t('streams.title'), icon: 'play' },
      { href: '/clips', keywords: ['clips', 'shorts', '切り抜き', '精華'], label: t('nav.clips'), icon: 'scissors' },
      { href: '/events', keywords: ['events', 'news', 'tournaments', '活動', 'イベント'], label: t('nav.news'), icon: 'megaphone' },
      { href: '/category', keywords: ['category', 'categories', 'games', '分類', 'カテゴリ'], label: t('nav.categories'), icon: 'tag' },
      { href: '/channels', keywords: ['channels', 'members'], label: t('nav.channels'), icon: 'people' },
      { href: '/channels/chat', keywords: ['chat', 'comments', 'appearances', '聊天室', 'チャット'], label: t('channels.chatActivityLink'), icon: 'chat' },
      { href: '/subtitles', keywords: ['translation', 'subtitles', '翻譯', '字幕'], label: t('nav.subtitles'), icon: 'note' },
      { href: '/music', keywords: ['music', 'bgm', 'covers'], label: t('nav.music'), icon: 'music' },
      { href: '/playlist', keywords: ['playlist', 'queue'], label: t('nav.playlist'), icon: 'list' },
      { href: '/songs', keywords: ['songs'], label: t('cmdk.pageSongs'), icon: 'note' },
      { href: '/favorites', keywords: ['favorites', 'following', 'oshi'], label: t('cmdk.pageFavorites'), icon: 'star' },
      { href: '/notes', keywords: ['notes', 'timestamps', '筆記', 'メモ'], label: t('nav.notes'), icon: 'bookmark' },
      { href: '/history', keywords: ['history', 'watched', '觀看紀錄', '視聴履歴'], label: t('nav.history'), icon: 'clock' },
      { href: '/search', keywords: ['search'], label: t('cmdk.pageSearch'), icon: 'search' },
      { href: '/updates', keywords: ['updates', 'changelog', '更新'], label: t('updates.title'), icon: 'sparkle' },
      { href: '/settings', keywords: ['settings', 'preferences', 'feedback'], label: t('nav.settings'), icon: 'gear' },
    ],
    [t],
  );

  const filteredPages = useMemo(() => {
    if (!trimmed) return pages;
    const q = trimmed.toLowerCase();
    return pages.filter((p) => {
      if (p.label.toLowerCase().includes(q)) return true;
      return p.keywords.some((k) => k.includes(q));
    });
  }, [pages, trimmed]);

  // Categories — matched in-browser against the cached vocabulary index, so
  // they land without waiting on the debounce or the round-trip below. The
  // fetch is a no-op after the first palette open (module-level cache).
  useEffect(() => {
    if (!trimmed) {
      setCategories([]);
      setSongs([]);
      return;
    }
    let cancelled = false;
    loadCategoryIndex()
      .then((state) => {
        if (!cancelled) setCategories(searchCategoryIndex(state, trimmed, CATEGORY_LIMIT));
      })
      .catch(() => {
        if (!cancelled) setCategories([]);
      });
    loadSongIndex()
      .then((state) => {
        if (!cancelled) setSongs(searchSongIndex(state, trimmed, SONG_LIMIT));
      })
      .catch(() => {
        if (!cancelled) setSongs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [trimmed]);

  // Reset selection whenever the result shape changes so the highlight
  // doesn't fall off the end of a shorter list.
  useEffect(() => {
    setActive(0);
  }, [trimmed]);

  // Flattened item list in display order — ArrowUp/Down walks this and
  // Enter navigates to `items[active].href`.
  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    for (const p of filteredPages) {
      out.push({ kind: 'page', href: p.href, label: p.label, icon: p.icon });
    }
    for (const c of results.channels) {
      out.push({ kind: 'channel', href: `/channel/${c.slug}`, data: c });
    }
    for (const c of categories) {
      out.push({ kind: 'category', href: categoryHref(c.value), data: c });
    }
    for (const song of songs) {
      out.push({ kind: 'song', href: `/songs/${song.id}`, data: song });
    }
    for (const s of results.streams) {
      out.push({ kind: 'stream', href: `/watch/${s.platform}/${s.videoId}`, data: s });
    }
    return out;
  }, [filteredPages, results, categories, songs]);

  // Focus the input on mount. Using rAF avoids fighting any open-frame
  // layout transition.
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, []);

  function navigate(item: Item | undefined) {
    if (!item) return;
    onClose();
    router.push(item.href);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      if (items.length === 0) return;
      e.preventDefault();
      setActive((i) => (i + 1) % items.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      if (items.length === 0) return;
      e.preventDefault();
      setActive((i) => (i - 1 + items.length) % items.length);
      return;
    }
    if (e.key === 'Enter') {
      if (items.length === 0) return;
      e.preventDefault();
      navigate(items[Math.min(active, items.length - 1)]);
      return;
    }
    if (e.key === 'Tab') {
      // Focus trap — only the input is focusable in the palette; rows are
      // mouse/keyboard-nav targets (highlighted via state, not via focus),
      // so Tab should just wrap back to the input rather than escape into
      // the page underneath.
      if (e.target === inputRef.current) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    }
  }

  function onBackdropMouseDown(e: React.MouseEvent) {
    // Click outside the dialog closes; clicks inside (input, rows) bubble
    // through their own handlers.
    if (e.target === e.currentTarget) {
      e.preventDefault();
      onClose();
    }
  }

  const pageSlice = items.filter((i) => i.kind === 'page');
  const channelSlice = items.filter((i) => i.kind === 'channel');
  const categorySlice = items.filter((i) => i.kind === 'category');
  const songSlice = items.filter((i) => i.kind === 'song');
  const streamSlice = items.filter((i) => i.kind === 'stream');
  const empty = items.length === 0;

  return (
    <div
      className="ts-cmdk-backdrop"
      role="presentation"
      onMouseDown={onBackdropMouseDown}
    >
      <div
        className="ts-cmdk-panel ts-glass"
        role="dialog"
        aria-modal="true"
        aria-label={t('cmdk.placeholder')}
        aria-labelledby={dialogTitleId}
        onKeyDown={onKeyDown}
      >
        <GlassBackdrop blur={14} strength={22} />
        <h2 id={dialogTitleId} className="ts-cmdk-srtitle">
          {t('cmdk.placeholder')}
        </h2>
        <div className="ts-cmdk-input-wrap">
          <SearchIcon className="ts-cmdk-input-icon" />
          <input
            ref={inputRef}
            type="text"
            inputMode="search"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={t('cmdk.placeholder')}
            aria-label={t('cmdk.placeholder')}
            // Same combobox contract as components/header-search.tsx: the
            // rows are highlighted via state rather than focus, so a screen
            // reader only learns which one is selected through
            // aria-activedescendant on the input.
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={
              items.length > 0 ? `${listboxId}-opt-${Math.min(active, items.length - 1)}` : undefined
            }
            className="ts-cmdk-input"
          />
        </div>
        <ul id={listboxId} className="ts-cmdk-list" role="listbox">
          {pageSlice.length > 0 && (
            <li role="presentation" className="ts-cmdk-group">
              <div className="ts-cmdk-group-label">{t('cmdk.sectionPages')}</div>
              {pageSlice.map((item, i) => {
                if (item.kind !== 'page') return null;
                const idx = i;
                return (
                  <Row
                    key={item.href}
                    id={`${listboxId}-opt-${idx}`}
                    active={active === idx}
                    onHover={() => setActive(idx)}
                    onPick={() => navigate(items[idx])}
                  >
                    <PageGlyph icon={item.icon} />
                    <span className="ts-cmdk-row__text">
                      <span className="ts-cmdk-row__title">{item.label}</span>
                      <span className="ts-cmdk-row__meta">{item.href}</span>
                    </span>
                  </Row>
                );
              })}
            </li>
          )}
          {channelSlice.length > 0 && (
            <li role="presentation" className="ts-cmdk-group">
              <div className="ts-cmdk-group-label">{t('cmdk.sectionChannels')}</div>
              {channelSlice.map((item, i) => {
                if (item.kind !== 'channel') return null;
                const idx = pageSlice.length + i;
                const avatar = avatarAt(item.data.avatarUrl, 64);
                return (
                  <Row
                    key={item.data.slug}
                    id={`${listboxId}-opt-${idx}`}
                    active={active === idx}
                    onHover={() => setActive(idx)}
                    onPick={() => navigate(items[idx])}
                  >
                    {avatar ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={avatar}
                        alt=""
                        className="ts-cmdk-row__avatar"
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <span className="ts-cmdk-row__avatar ts-cmdk-row__avatar--placeholder" aria-hidden />
                    )}
                    <span className="ts-cmdk-row__text">
                      <span className="ts-cmdk-row__title">{item.data.displayName}</span>
                      <span className="ts-cmdk-row__meta">/{item.data.slug}</span>
                    </span>
                  </Row>
                );
              })}
            </li>
          )}
          {categorySlice.length > 0 && (
            <li role="presentation" className="ts-cmdk-group">
              <div className="ts-cmdk-group-label">{t('cmdk.sectionCategories')}</div>
              {categorySlice.map((item, i) => {
                if (item.kind !== 'category') return null;
                const idx = pageSlice.length + channelSlice.length + i;
                return (
                  <Row
                    key={`${item.data.kind}:${item.data.value}`}
                    id={`${listboxId}-opt-${idx}`}
                    active={active === idx}
                    onHover={() => setActive(idx)}
                    onPick={() => navigate(items[idx])}
                  >
                    <PageGlyph icon="tag" />
                    <span className="ts-cmdk-row__text">
                      <span className="ts-cmdk-row__title">
                        {localizedCategoryLabel(item.data.value, item.data.label, t)}
                      </span>
                      <span className="ts-cmdk-row__meta">
                        {item.data.count > 0
                          ? t('cmdk.categoryStreamCount', { count: item.data.count })
                          : item.href}
                      </span>
                    </span>
                  </Row>
                );
              })}
            </li>
          )}
          {songSlice.length > 0 && (
            <li role="presentation" className="ts-cmdk-group">
              <div className="ts-cmdk-group-label">{t('cmdk.sectionSongs')}</div>
              {songSlice.map((item, i) => {
                if (item.kind !== 'song') return null;
                const idx =
                  pageSlice.length + channelSlice.length + categorySlice.length + i;
                const meta = [
                  item.data.isVspoOriginal ? t('search.songOriginal') : item.data.artist,
                  t('search.songPerformanceCount', {
                    count: item.data.performanceCount,
                    plural: item.data.performanceCount === 1 ? '' : 's',
                  }),
                ].filter(Boolean);
                return (
                  <Row
                    key={item.data.id}
                    id={`${listboxId}-opt-${idx}`}
                    active={active === idx}
                    onHover={() => setActive(idx)}
                    onPick={() => navigate(items[idx])}
                  >
                    <PageGlyph icon="note" />
                    <span className="ts-cmdk-row__text">
                      <span className="ts-cmdk-row__title">{item.data.title}</span>
                      <span className="ts-cmdk-row__meta">{meta.join(' · ')}</span>
                    </span>
                  </Row>
                );
              })}
            </li>
          )}
          {streamSlice.length > 0 && (
            <li role="presentation" className="ts-cmdk-group">
              <div className="ts-cmdk-group-label">{t('cmdk.sectionRecent')}</div>
              {streamSlice.map((item, i) => {
                if (item.kind !== 'stream') return null;
                const idx =
                  pageSlice.length +
                  channelSlice.length +
                  categorySlice.length +
                  songSlice.length +
                  i;
                return (
                  <Row
                    key={item.data.id}
                    id={`${listboxId}-opt-${idx}`}
                    active={active === idx}
                    onHover={() => setActive(idx)}
                    onPick={() => navigate(items[idx])}
                  >
                    <PageGlyph icon="play" />
                    <span className="ts-cmdk-row__text">
                      <span className="ts-cmdk-row__title">{item.data.title}</span>
                      <span className="ts-cmdk-row__meta">{item.data.channelDisplayName}</span>
                    </span>
                  </Row>
                );
              })}
            </li>
          )}
          {empty && (
            <li role="presentation" className="ts-cmdk-empty">
              {t('cmdk.empty')}
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}

function Row({
  id,
  active,
  onHover,
  onPick,
  children,
}: {
  /** Target of the input's aria-activedescendant. */
  id: string;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
  children: React.ReactNode;
}) {
  return (
    // Using a button-styled <div> rather than a real <a> because routing
    // happens via the router (programmatic) and we want the parent's keydown
    // to fully control selection — having a focusable anchor would steal
    // Tab/Shift-Tab from the input.
    <div
      id={id}
      role="option"
      aria-selected={active}
      className={`ts-cmdk-row${active ? ' is-active' : ''}`}
      onMouseEnter={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onPick();
      }}
    >
      {children}
    </div>
  );
}

function SearchIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function PageGlyph({ icon }: { icon: string }) {
  return (
    <span className="ts-cmdk-row__glyph" aria-hidden>
      {iconPath(icon)}
    </span>
  );
}

function iconPath(name: string) {
  // Inline SVGs (no icon-library dep). Sized to 18×18 to match the avatar
  // glyph slot — keeps the row alignment consistent across kinds.
  const common = {
    width: 18,
    height: 18,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  switch (name) {
    case 'home':
      return (
        <svg {...common}>
          <path d="m3 11 9-8 9 8" />
          <path d="M5 10v10h14V10" />
        </svg>
      );
    case 'calendar':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="18" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
      );
    case 'tag':
      return (
        <svg {...common}>
          <path d="M20.6 13.4 12 4.8V2H4.8v7.2h2.8l8.6 8.6a2 2 0 0 0 2.8 0l1.6-1.6a2 2 0 0 0 0-2.8Z" />
          <circle cx="8" cy="6" r="1" />
        </svg>
      );
    case 'people':
      return (
        <svg {...common}>
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      );
    case 'music':
      return (
        <svg {...common}>
          <path d="M9 18V5l12-2v13" />
          <circle cx="6" cy="18" r="3" />
          <circle cx="18" cy="16" r="3" />
        </svg>
      );
    case 'list':
      return (
        <svg {...common}>
          <path d="M8 6h13M8 12h13M8 18h13" />
          <circle cx="3" cy="6" r="1" />
          <circle cx="3" cy="12" r="1" />
          <circle cx="3" cy="18" r="1" />
        </svg>
      );
    case 'note':
      return (
        <svg {...common}>
          <path d="M9 18V5l12-2v13" />
          <circle cx="6" cy="18" r="3" />
        </svg>
      );
    case 'search':
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      );
    case 'gear':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      );
    case 'star':
      return (
        <svg {...common}>
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
        </svg>
      );
    case 'play':
      return (
        <svg {...common}>
          <polygon points="6 4 20 12 6 20 6 4" />
        </svg>
      );
    case 'scissors':
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <line x1="20" y1="4" x2="8.12" y2="15.88" />
          <line x1="14.47" y1="14.48" x2="20" y2="20" />
          <line x1="8.12" y1="8.12" x2="12" y2="12" />
        </svg>
      );
    case 'megaphone':
      return (
        <svg {...common}>
          <path d="m3 11 18-5v12L3 14v-3Z" />
          <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
        </svg>
      );
    case 'chat':
      return (
        <svg {...common}>
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      );
    case 'bookmark':
      return (
        <svg {...common}>
          <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
        </svg>
      );
    case 'clock':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      );
    case 'sparkle':
      return (
        <svg {...common}>
          <path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z" />
        </svg>
      );
    default:
      return null;
  }
}
