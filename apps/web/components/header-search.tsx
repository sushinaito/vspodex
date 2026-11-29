'use client';

import { trackUsage } from '@/lib/usage/client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt, thumbAt } from '@/lib/img';
import {
  loadChannelIndex,
  searchChannelIndex,
  type ChannelIndexEntry,
} from '@/lib/search/channel-index';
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
import { generationLabel, branchLabel } from '@/lib/member-meta';
import { createQueryCache, useDebouncedJsonQuery } from '@/lib/client-query';
import { shouldFetchTypeahead } from '@/lib/search/typeahead-min';

interface StreamHit {
  id: string;
  platform: string;
  platformVideoId: string;
  title: string;
  status: string;
  thumbnailUrl: string | null;
  channel: {
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

type Item =
  | { kind: 'channel'; href: string; data: ChannelIndexEntry }
  | { kind: 'category'; href: string; data: CategoryHit }
  | { kind: 'song'; href: string; data: SongIndexEntry }
  | { kind: 'stream'; href: string; data: StreamHit }
  | { kind: 'all'; href: string; query: string };

const CATEGORY_LIMIT = 4;
const SONG_LIMIT = 4;

// The server half waits for typing to pause; each fetch is a D1 search.
const DEBOUNCE_MS = 250;
// Local channel, category and song matching starts at one character.
const MIN_CHARS = 1;

// Module-scoped cache so retyping a recent query is free across re-mounts of
// the header (e.g. soft-navigation through next/link). Shared machinery in
// lib/client-query; only the endpoint and shape live here.
const streamCache = createQueryCache<{ streams: StreamHit[] }>(32);

// Detect macOS so the shortcut hint shows the right modifier glyph. The
// listener itself accepts both Cmd and Ctrl (see effect below) — only the
// visual chip needs OS-awareness. `navigator.userAgentData.platform` is the
// modern source; we fall back to `navigator.platform` for Safari + older
// Firefox where UA-Client-Hints aren't shipped yet.
function detectIsMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaData = (navigator as Navigator & {
    userAgentData?: { platform?: string };
  }).userAgentData;
  const platform = uaData?.platform ?? navigator.platform ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function HeaderSearch() {
  const { t } = useI18n();
  const router = useRouter();
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);

  // Start as `null` so SSR + first client render match (the server can't know
  // the platform). The real value lands in the first effect tick — the hint
  // chip stays hidden until then to avoid a flash of the wrong glyph.
  const [isMac, setIsMac] = useState<boolean | null>(null);
  useEffect(() => {
    setIsMac(detectIsMac());
  }, []);

  const [value, setValue] = useState('');
  // Search work uses the deferred value, so React commits the keystroke
  // (input update) before kicking off the (cheap) channel scan and the
  // (network-bound) stream fetch — the input never feels laggy under load.
  const deferred = useDeferredValue(value);
  const trimmed = deferred.trim();

  const [channels, setChannels] = useState<ChannelIndexEntry[]>([]);
  const [categories, setCategories] = useState<CategoryHit[]>([]);
  const [songs, setSongs] = useState<SongIndexEntry[]>([]);
  const [open, setOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [indexReady, setIndexReady] = useState(false);

  // Streams — server fetch with cache + debounce + abort, via the shared
  // client-query seam.
  // One Latin character matches most streams; the server waits for two
  // (lib/search/typeahead-min.ts) while local matching still answers one.
  const trimmedHref =
    shouldFetchTypeahead(trimmed) ? `/api/search?q=${encodeURIComponent(trimmed)}` : null;
  const { data: streams, loading: streamsLoading } = useDebouncedJsonQuery<{ streams: StreamHit[] }>({
    key: trimmed,
    href: trimmedHref,
    fallback: { streams: [] },
    cache: streamCache,
    debounceMs: DEBOUNCE_MS,
  });
  const streamHits = streams?.streams ?? null;


  // Lazy-load the channel + category indexes on first focus. Most page
  // sessions never touch search, so paying ~30-60 KB upfront for everyone is
  // wasteful. `allSettled` so one index failing doesn't take out the other —
  // whichever loaded still autocompletes, and streams keep working via the
  // server route regardless.
  function ensureIndex() {
    if (indexReady) return;
    Promise.allSettled([loadChannelIndex(), loadCategoryIndex(), loadSongIndex()]).then(
      () => setIndexReady(true),
    );
  }

  // Channels — synchronous local match. Re-runs only when the (deferred)
  // query or the index-ready flag changes; the index reference is stable
  // across renders once loaded.
  useEffect(() => {
    if (!indexReady || trimmed.length < MIN_CHARS) {
      setChannels([]);
      setCategories([]);
      setSongs([]);
      return;
    }
    loadChannelIndex()
      .then((state) => setChannels(searchChannelIndex(state, trimmed, 8)))
      .catch(() => setChannels([]));
    loadCategoryIndex()
      .then((state) => setCategories(searchCategoryIndex(state, trimmed, CATEGORY_LIMIT)))
      .catch(() => setCategories([]));
    loadSongIndex()
      .then((state) => setSongs(searchSongIndex(state, trimmed, SONG_LIMIT)))
      .catch(() => setSongs([]));
  }, [trimmed, indexReady]);

  // Reset highlight when the result set changes shape.
  useEffect(() => {
    setActive(0);
    if (trimmed.length >= MIN_CHARS) trackUsage('search', 'attempted');
  }, [trimmed]);

  // Flatten the result groups into a single array indexed by `active` so
  // ArrowUp/ArrowDown can walk through everything in one stride. The "view
  // all" sentinel goes last when the query is non-empty.
  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    for (const c of channels) {
      out.push({ kind: 'channel', href: `/channel/${c.slug}`, data: c });
    }
    // Categories sit between channels and streams, matching the section
    // order of the /search results page.
    for (const c of categories) {
      out.push({ kind: 'category', href: categoryHref(c.value), data: c });
    }
    for (const s of songs) {
      out.push({ kind: 'song', href: `/songs/${s.id}`, data: s });
    }
    if (streamHits) {
      for (const s of streamHits) {
        out.push({ kind: 'stream', href: `/watch/${s.platform}/${s.platformVideoId}`, data: s });
      }
    }
    if (trimmed.length >= MIN_CHARS) {
      out.push({ kind: 'all', href: `/search?q=${encodeURIComponent(trimmed)}`, query: trimmed });
    }
    return out;
  }, [channels, categories, songs, streamHits, trimmed]);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (!wrapperRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setMobileOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  // Cmd/Ctrl+K focuses the input — small QoL win for keyboard-first users.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setMobileOpen(true);
        ensureIndex();
        window.requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // ensureIndex is stable enough — referenced via closure of the same
    // setIndexReady setter that React guarantees stable. Listing it would
    // re-bind on every render, which is wasteful for a global keydown
    // listener.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function navigate(item: Item | undefined) {
    if (!item) return;
    if (item.kind !== 'all' && trimmed.length >= MIN_CHARS) trackUsage('search');
    setOpen(false);
    setMobileOpen(false);
    inputRef.current?.blur();
    router.push(item.href, { scroll: true });
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      if (items.length === 0) return;
      e.preventDefault();
      setOpen(true);
      setActive((i) => (i + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      if (items.length === 0) return;
      e.preventDefault();
      setOpen(true);
      setActive((i) => (i - 1 + items.length) % items.length);
    } else if (e.key === 'Enter') {
      if (items.length === 0) return;
      e.preventDefault();
      navigate(items[Math.min(active, items.length - 1)]);
    } else if (e.key === 'Escape') {
      if (open || mobileOpen) {
        e.preventDefault();
        setOpen(false);
        setMobileOpen(false);
      }
    }
  }

  const showDropdown = open && trimmed.length >= MIN_CHARS;
  const empty =
    channels.length === 0 &&
    categories.length === 0 &&
    songs.length === 0 &&
    streamHits !== null &&
    streamHits.length === 0 &&
    !streamsLoading;

  return (
    <div className={`ts-search${mobileOpen ? ' is-mobile-open' : ''}`} ref={wrapperRef}>
      <button
        type="button"
        className="ts-search-toggle"
        aria-label={t('search.open')}
        aria-expanded={mobileOpen}
        onClick={() => {
          setMobileOpen(true);
          setOpen(true);
          ensureIndex();
          window.requestAnimationFrame(() => inputRef.current?.focus());
        }}
      >
        <SearchIcon />
      </button>
      <div className="ts-search-input-wrap">
        <SearchIcon className="ts-search-icon" />
        <input
          id={`${listboxId}-input`}
          ref={inputRef}
          type="search"
          inputMode="search"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setOpen(true);
            ensureIndex();
          }}
          onFocus={() => {
            setMobileOpen(true);
            setOpen(true);
            ensureIndex();
          }}
          onKeyDown={onKeyDown}
          placeholder={t('search.placeholder')}
          aria-label={t('search.aria')}
          role="combobox"
          aria-expanded={showDropdown}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={
            showDropdown && items.length > 0 ? `${listboxId}-opt-${Math.min(active, items.length - 1)}` : undefined
          }
          className="ts-search-input"
        />
        {value ? (
          <button
            type="button"
            aria-label={t('search.clear')}
            className="ts-search-clear"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setValue('');
              setChannels([]);
              setCategories([]);
              setSongs([]);
              setOpen(false);
              inputRef.current?.focus();
            }}
          >
            ×
          </button>
        ) : (
          <>
            {isMac !== null && (
              <kbd className="ts-cmdk-hint" aria-hidden>
                {isMac ? '⌘ K' : 'Ctrl K'}
              </kbd>
            )}
            <button
              type="button"
              aria-label={t('search.close')}
              className="ts-search-clear ts-search-close"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setOpen(false);
                setMobileOpen(false);
                inputRef.current?.blur();
              }}
            >
              ×
            </button>
          </>
        )}
      </div>
      {showDropdown && (
        <div className="ts-search-pop" role="presentation">
          <ul id={listboxId} role="listbox" className="ts-search-list">
            {channels.length > 0 && (
              <li role="presentation" className="ts-search-group">
                <div className="ts-search-group-label">{t('search.channels')}</div>
                {channels.map((c, i) => {
                  const idx = i;
                  return (
                    <ChannelRow
                      key={c.id}
                      channel={c}
                      id={`${listboxId}-opt-${idx}`}
                      active={active === idx}
                      onPick={() => navigate(items[idx])}
                      onHover={() => setActive(idx)}
                    />
                  );
                })}
              </li>
            )}
            {categories.length > 0 && (
              <li role="presentation" className="ts-search-group">
                <div className="ts-search-group-label">{t('search.categories')}</div>
                {categories.map((c, i) => {
                  const idx = channels.length + i;
                  return (
                    <CategoryRow
                      key={`${c.kind}:${c.value}`}
                      category={c}
                      id={`${listboxId}-opt-${idx}`}
                      active={active === idx}
                      onPick={() => navigate(items[idx])}
                      onHover={() => setActive(idx)}
                    />
                  );
                })}
              </li>
            )}
            {songs.length > 0 && (
              <li role="presentation" className="ts-search-group">
                <div className="ts-search-group-label">{t('search.songs')}</div>
                {songs.map((s, i) => {
                  const idx = channels.length + categories.length + i;
                  return (
                    <SongRow
                      key={s.id}
                      song={s}
                      id={`${listboxId}-opt-${idx}`}
                      active={active === idx}
                      onPick={() => navigate(items[idx])}
                      onHover={() => setActive(idx)}
                      t={t}
                    />
                  );
                })}
              </li>
            )}
            {streamHits && streamHits.length > 0 && (
              <li role="presentation" className="ts-search-group">
                <div className="ts-search-group-label">{t('search.streams')}</div>
                {streamHits.map((s, i) => {
                  const idx = channels.length + categories.length + songs.length + i;
                  return (
                    <StreamRow
                      key={s.id}
                      stream={s}
                      id={`${listboxId}-opt-${idx}`}
                      active={active === idx}
                      onPick={() => navigate(items[idx])}
                      onHover={() => setActive(idx)}
                    />
                  );
                })}
              </li>
            )}
            {empty && (
              <li role="presentation" className="ts-search-empty">
                {t('search.noResults', { query: trimmed })}
              </li>
            )}
            {streamHits === null &&
              streamsLoading &&
              channels.length === 0 &&
              categories.length === 0 &&
              songs.length === 0 && (
                <li role="presentation" className="ts-search-empty">{t('search.loading')}</li>
              )}
            {trimmed.length >= MIN_CHARS && (
              <li
                id={`${listboxId}-opt-${items.length - 1}`}
                role="option"
                aria-selected={active === items.length - 1}
                className={`ts-search-all ${active === items.length - 1 ? 'is-active' : ''}`}
                onMouseEnter={() => setActive(items.length - 1)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  navigate(items[items.length - 1]);
                }}
              >
                {t('search.allResults', { query: trimmed })}
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

function ChannelRow({
  channel,
  id,
  active,
  onPick,
  onHover,
}: {
  channel: ChannelIndexEntry;
  id: string;
  active: boolean;
  onPick: () => void;
  onHover: () => void;
}) {
  const avatar = avatarAt(channel.avatarUrl, 64);
  const branch = branchLabel(channel.country);
  const gen = generationLabel(channel.generation);
  const team = channel.legacyTeam;
  return (
    <Link
      id={id}
      role="option"
      aria-selected={active}
      href={`/channel/${channel.slug}`}
      prefetch={false}
      className={`ts-search-row ${active ? 'is-active' : ''}`}
      onMouseEnter={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onPick();
      }}
    >
      {avatar ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={avatar}
          alt=""
          className="ts-search-row__avatar"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
        />
      ) : (
        <span className="ts-search-row__avatar ts-search-row__avatar--placeholder" aria-hidden />
      )}
      <span className="ts-search-row__text">
        <span className="ts-search-row__title">{channel.displayName}</span>
        <span className="ts-search-row__meta">
          {[branch, gen, team].filter(Boolean).join(' · ') || channel.primaryPlatform}
        </span>
      </span>
    </Link>
  );
}

/**
 * A category suggestion. No avatar or thumbnail — a category is a label, and
 * the count is what tells the reader whether the destination is a busy
 * archive or a one-off. Renders the count only when we have one: the static
 * vocabulary (雑談 / 歌枠) ships without one rather than paying an aggregate
 * per keystroke to produce it.
 */
function CategoryRow({
  category,
  id,
  active,
  onPick,
  onHover,
}: {
  category: CategoryHit;
  id: string;
  active: boolean;
  onPick: () => void;
  onHover: () => void;
}) {
  const { t } = useI18n();
  const label = localizedCategoryLabel(category.value, category.label, t);
  return (
    <Link
      id={id}
      role="option"
      aria-selected={active}
      href={categoryHref(category.value)}
      prefetch={false}
      className={`ts-search-row ts-search-row--category ${active ? 'is-active' : ''}`}
      onMouseEnter={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onPick();
      }}
    >
      <span className="ts-search-row__badge" aria-hidden>
        <TagIcon />
      </span>
      <span className="ts-search-row__text">
        <span className="ts-search-row__title">{label}</span>
      </span>
      {category.count > 0 && (
        <span className="ts-search-row__count">{category.count}</span>
      )}
    </Link>
  );
}

/**
 * A song suggestion. Meta line carries the original artist (or the VSpo
 * -original marker, where there is no outside artist to name) and the number
 * of members who have performed it.
 */
function SongRow({
  song,
  id,
  active,
  onPick,
  onHover,
  t,
}: {
  song: SongIndexEntry;
  id: string;
  active: boolean;
  onPick: () => void;
  onHover: () => void;
  t: ReturnType<typeof useI18n>['t'];
}) {
  const meta = [
    song.isVspoOriginal ? t('search.songOriginal') : song.artist,
    t('search.songPerformanceCount', {
      count: song.performanceCount,
      plural: song.performanceCount === 1 ? '' : 's',
    }),
  ].filter(Boolean);
  return (
    <Link
      id={id}
      role="option"
      aria-selected={active}
      href={`/songs/${song.id}`}
      prefetch={false}
      className={`ts-search-row ts-search-row--song ${active ? 'is-active' : ''}`}
      onMouseEnter={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onPick();
      }}
    >
      <span className="ts-search-row__badge" aria-hidden>
        <NoteIcon />
      </span>
      <span className="ts-search-row__text">
        <span className="ts-search-row__title">{song.title}</span>
        <span className="ts-search-row__meta">{meta.join(' · ')}</span>
      </span>
    </Link>
  );
}

function StreamRow({
  stream,
  id,
  active,
  onPick,
  onHover,
}: {
  stream: StreamHit;
  id: string;
  active: boolean;
  onPick: () => void;
  onHover: () => void;
}) {
  const thumb = thumbAt(stream.thumbnailUrl, 'mq');
  return (
    <Link
      id={id}
      role="option"
      aria-selected={active}
      href={`/watch/${stream.platform}/${stream.platformVideoId}`}
      prefetch={false}
      className={`ts-search-row ${active ? 'is-active' : ''}`}
      onMouseEnter={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onPick();
      }}
    >
      {thumb ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={thumb}
          alt=""
          className="ts-search-row__thumb"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
        />
      ) : (
        <span className="ts-search-row__thumb ts-search-row__thumb--placeholder" aria-hidden />
      )}
      <span className="ts-search-row__text">
        <span className="ts-search-row__title">{stream.title}</span>
        <span className="ts-search-row__meta">{stream.channel.displayName}</span>
      </span>
    </Link>
  );
}

function TagIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M20.6 13.4 12 4.8V2H4.8v7.2h2.8l8.6 8.6a2 2 0 0 0 2.8 0l1.6-1.6a2 2 0 0 0 0-2.8Z" />
      <circle cx="8" cy="6" r="1" />
    </svg>
  );
}

function NoteIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M9 18V5l10-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="16" cy="16" r="3" />
    </svg>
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
