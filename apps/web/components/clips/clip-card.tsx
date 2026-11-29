'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useI18n } from '@/components/i18n-provider';
import { thumbAt, avatarAt } from '@/lib/img';
import { formatTimecode, toIsoOrNull } from '@/lib/utils';
import { buildXShareIntentUrl, canUseNativeShare, copyTextWithFallback } from '@/lib/share';
import { Icon } from '@/components/console/icon';
import { LocalTime } from '@/components/local-time';
import {
  toggleClipFavoriteAction,
  toggleClipBlockAction,
  toggleClipChannelBlockAction,
} from '@/lib/actions/clips';
import type { ClipCardRow } from '@/lib/clips/queries';

interface Props {
  clip: ClipCardRow;
  signedIn: boolean;
  favorited: boolean;
  /** Fires after a successful block so the parent can drop the card locally. */
  onBlocked?: (clip: ClipCardRow) => void;
  onChannelBlocked?: (clipChannelId: string) => void;
  onFavoriteChanged?: (favorited: boolean) => void;
}

/** Kept in JS because the portal needs it for right-alignment maths. */
const MENU_WIDTH = 210;

function formatDuration(seconds: number | null): string | null {
  if (seconds === null || seconds <= 0) return null;
  return formatTimecode(seconds);
}

/**
 * A clip card, built from the console card (`ts-cs-card*`) that the channel
 * page's archive grid uses, so clips sit in the same visual system rather
 * than a second one invented alongside it.
 *
 * Three deliberate corrections to the first version of this component:
 *
 *   - **The thumbnail is always 16:9**, including Shorts. Giving Shorts a
 *     taller frame made card heights ragged across the grid; a SHORTS badge
 *     carries that information instead, the way the duration pill does.
 *   - **Clips play in-site.** The card links to `/watch/youtube/<id>`, not
 *     out to youtube.com — same as a stream or an archive entry.
 *   - **Actions live behind a `⋮` menu**, YouTube-style, anchored bottom-right.
 *     This has to be a PORTAL: `.ts-cs-card` sets `overflow: hidden`, and its
 *     hover state applies a `transform`, which makes the card a containing
 *     block — so even `position: fixed` gets clipped while the pointer is over
 *     the card, which is exactly when the menu is open. Rendering into
 *     `document.body` with coordinates measured off the trigger is the only
 *     thing that works here; it is the same approach `collab-pill.tsx` uses
 *     for the same reason.
 */
export function ClipCard({ clip, signedIn, favorited, onBlocked, onChannelBlocked, onFavoriteChanged }: Props) {
  const { t } = useI18n();
  const [isFavorited, setIsFavorited] = useState(favorited);
  const [pending, startTransition] = useTransition();
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => setMounted(true), []);

  // Right-align the menu to the trigger, flipping above when it would run off
  // the bottom — cards in the last grid row otherwise open into nothing.
  const recomputeCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const h = menuRef.current?.offsetHeight ?? 0;
    const belowTop = rect.bottom + 6;
    const flip = h > 0 && belowTop + h > window.innerHeight - 8;
    setCoords({
      top: flip ? Math.max(8, rect.top - 6 - h) : belowTop,
      left: Math.max(8, Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8)),
    });
  }, []);

  useLayoutEffect(() => {
    if (menuOpen) recomputeCoords();
  }, [menuOpen, recomputeCoords]);

  /**
   * Callback ref, not a plain one: the flip decision needs the menu's HEIGHT,
   * which is 0 until it has actually rendered. Measuring only on open put
   * every menu below its trigger, so cards in the bottom row opened off-screen.
   * Re-measuring the moment the node mounts is what makes the flip work.
   */
  const attachMenu = useCallback(
    (node: HTMLDivElement | null) => {
      menuRef.current = node;
      if (node) recomputeCoords();
    },
    [recomputeCoords],
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    // Fixed coords are cached, so any scroll would leave the menu floating
    // away from its card. Close instead of tracking.
    const onScroll = () => setMenuOpen(false);
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', recomputeCoords);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', recomputeCoords);
    };
  }, [menuOpen, recomputeCoords]);

  const duration = formatDuration(clip.durationSeconds);
  const watchHref = `/watch/youtube/${encodeURIComponent(clip.platformVideoId)}`;
  const thumb = thumbAt(clip.thumbnailUrl, 'hq');
  const clipperHref = `/clips/channel/${encodeURIComponent(clip.clipChannel.platformChannelId)}`;
  const publishedAtIso = toIsoOrNull(clip.publishedAt);
  const toggleFavorite = () => {
    // Optimistic — a failed toggle rolls back rather than leaving the star
    // in a state the server disagrees with.
    const next = !isFavorited;
    setIsFavorited(next);
    startTransition(async () => {
      try {
        const res = await toggleClipFavoriteAction(clip.id);
        setIsFavorited(res.favorited);
        onFavoriteChanged?.(res.favorited);
      } catch {
        setIsFavorited(!next);
      }
    });
  };

  const blockClip = () => {
    setMenuOpen(false);
    startTransition(async () => {
      try {
        await toggleClipBlockAction(clip.id);
        onBlocked?.(clip);
      } catch {
        /* leave the card in place — the list reconciles on next load */
      }
    });
  };

  const blockChannel = () => {
    setMenuOpen(false);
    startTransition(async () => {
      try {
        await toggleClipChannelBlockAction(clip.clipChannel.id);
        onChannelBlocked?.(clip.clipChannel.id);
      } catch {
        /* as above */
      }
    });
  };

  const shareClip = async () => {
    const url = new URL(watchHref, window.location.origin).toString();
    if (canUseNativeShare()) {
      setMenuOpen(false);
      try {
        await navigator.share({ title: clip.title, url });
      } catch {
        // dismissed
      }
      return;
    }
    const ok = await copyTextWithFallback(url, t('watch.copyLinkPrompt'));
    if (ok) {
      setCopied(true);
      window.setTimeout(() => {
        setCopied(false);
        setMenuOpen(false);
      }, 1200);
    } else {
      setMenuOpen(false);
    }
  };

  const shareUrl = mounted ? new URL(watchHref, window.location.origin).toString() : watchHref;
  const xShareHref = buildXShareIntentUrl({
    url: shareUrl,
    title: clip.title,
    channelName: clip.clipChannel.displayName ?? undefined,
  });

  return (
    <div className="ts-cs-card ts-clip-card" data-pending={pending ? '' : undefined}>
      <Link href={watchHref} prefetch={false} className="ts-cs-card__thumb" aria-label={clip.title}>
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={thumb}
            alt={clip.title}
            loading="lazy"
            decoding="async"
            fetchPriority="low"
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="ts-cs-card__thumb-empty" aria-hidden>
            {t('stream.noThumbnail')}
          </span>
        )}
        {clip.isShort && <span className="ts-clip-card__short">SHORTS</span>}
        {/* No platform badge: every clip is a YouTube video, so the icon is
            the same on every card and tells the viewer nothing. */}
        {duration && <span className="ts-cs-card__duration">{duration}</span>}
      </Link>

      <div className="ts-cs-card__body">
        {clip.clipChannel.avatarUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            className="ts-cs-card__avatar"
            src={avatarAt(clip.clipChannel.avatarUrl, 64) ?? undefined}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="ts-cs-card__avatar-fallback" aria-hidden>
            {(clip.clipChannel.displayName ?? '?').slice(0, 1)}
          </span>
        )}

        <div className="ts-cs-card__text">
          <Link href={watchHref} prefetch={false} className="ts-cs-card__title-link">
            {/* The clamp lives on .ts-cs-card__title, not the link — without
                this span titles run to any number of lines and card heights
                go ragged across the grid. */}
            <span className="ts-cs-card__title">{clip.title}</span>
          </Link>

          {/* Clipper only. The talent is already implied by how you got
              here (the rail filter, a member's channel tab, or the source
              stream's watch page), and member chips made every card a
              different height. */}
          <div className="ts-clip-card__meta">
            <Link href={clipperHref} prefetch={false} className="ts-clip-card__clipper">
              {clip.clipChannel.displayName ?? t('clips.unknownClipper')}
            </Link>
          </div>

          {/* The date keeps its own SECOND line, which it used to share with a
              view count. The grid runs five columns at desktop width — a
              ~215px card — and the clipper is the only elastic segment, so it
              ellipsed away to nothing the moment anything sat beside it here.
              published_at is set on every real clip, so card heights stay
              uniform across the grid. */}
          {publishedAtIso && (
            <div className="ts-clip-card__stats">
              <span className="ts-clip-card__date">
                <LocalTime date={publishedAtIso} mode="auto" />
              </span>
            </div>
          )}

          <div className="ts-clip-card__actions">
            <button
              type="button"
              ref={triggerRef}
              className="ts-clip__act ts-clip-card__menu-btn"
              onClick={() => setMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={t('clips.moreActions')}
              title={t('clips.moreActions')}
            >
              <Icon name="dots" size={16} />
            </button>
          </div>
        </div>
      </div>

      {mounted && menuOpen && coords
        ? createPortal(
            <div
              ref={attachMenu}
              role="menu"
              className="ts-clip-menu"
              style={{ top: coords.top, left: coords.left, width: MENU_WIDTH }}
            >
              {signedIn && (
                <>
                  <button type="button" role="menuitem" onClick={toggleFavorite}>
                    <Icon name={isFavorited ? 'starF' : 'star'} size={15} />
                    <span>{isFavorited ? t('clips.unfavorite') : t('clips.favorite')}</span>
                  </button>
                  <button type="button" role="menuitem" onClick={blockClip}>
                    <Icon name="x" size={15} />
                    <span>{t('clips.hideClip')}</span>
                  </button>
                  <button type="button" role="menuitem" onClick={blockChannel}>
                    <Icon name="eye" size={15} />
                    <span>{t('clips.hideClipper')}</span>
                  </button>
                </>
              )}
              <button type="button" role="menuitem" data-action="share" onClick={() => void shareClip()}>
                <Icon name={copied ? 'check' : 'link'} size={15} />
                <span aria-live="polite">{copied ? t('watch.copiedLink') : t('stream.shareLink')}</span>
              </button>
              <a
                role="menuitem"
                href={xShareHref}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMenuOpen(false)}
              >
                <Icon name="xLogo" size={14} />
                <span>{t('watch.shareOnX')}</span>
              </a>
              <a
                role="menuitem"
                href={`https://www.youtube.com/watch?v=${encodeURIComponent(clip.platformVideoId)}`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMenuOpen(false)}
              >
                {/* Neutral 'link' glyph, not the YouTube mark: every other row
                    here is a monochrome stroke icon, and dropping a red brand
                    logo into the list breaks that rhythm. Every clip is a
                    YouTube video anyway, so the logo carries no information. */}
                <Icon name="link" size={15} />
                <span>{t('watch.externalOnPlatform', { platform: 'YouTube' })}</span>
              </a>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
