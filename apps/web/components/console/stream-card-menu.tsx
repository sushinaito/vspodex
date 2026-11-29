'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { loginHref } from '@/lib/auth/login-href';
import { externalStreamUrl, platformLabel } from '@/lib/platform-links';
import type { ConsoleStreamRow } from './types';

const MENU_WIDTH = 220;

interface Props {
  stream: ConsoleStreamRow;
  /** Shared with the playlist picker, which anchors to the same trigger. */
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
  /** Session read has settled and there is no session. */
  signedOut: boolean;
  canSave: boolean;
  saved: boolean;
  onAddToPlaylist: () => void;
}

/**
 * The stream card's action menu, behind one ⋯ trigger: save to a playlist,
 * share, watch on the platform, open the channel. It replaces a lone "+" that
 * could only save, and was a dead (disabled) control for signed-out viewers.
 * Same portal + fixed-position pattern as the clip card's menu
 * (components/clips/clip-card.tsx), for the same reason: cards clip overflow.
 */
export function StreamCardMenu({ stream, triggerRef, signedOut, canSave, saved, onAddToPlaylist }: Props) {
  const { t } = useI18n();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // The portal target only exists in the browser.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setMounted(true), []);

  // Right-align to the trigger; flip above when the menu would run off the bottom.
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
  }, [triggerRef]);

  useLayoutEffect(() => {
    if (open) recomputeCoords();
  }, [open, recomputeCoords]);

  const attachMenu = useCallback(
    (node: HTMLDivElement | null) => {
      menuRef.current = node;
      if (node) {
        recomputeCoords();
        node.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
      }
    },
    [recomputeCoords],
  );

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    // Fixed coords are cached, so a scroll would leave the menu floating away
    // from its card. Close instead of tracking.
    const onScroll = () => setOpen(false);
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
  }, [open, recomputeCoords, triggerRef]);

  const watchPath = `/watch/${stream.platform}/${stream.platformVideoId}`;
  // A live or scheduled Twitch stream lives at the channel URL, and card rows
  // carry no Twitch handle; leave the item out rather than link a dead VOD.
  const externalHref =
    stream.platform === 'twitch' && stream.status !== 'ended'
      ? null
      : externalStreamUrl(stream.platform, stream.platformVideoId, { status: stream.status });

  const save = () => {
    setOpen(false);
    if (signedOut) {
      // `next` from the visible URL, filters included (the fragment holds
      // client-side ones); the router can report a middleware rewrite target.
      router.push(loginHref(window.location.pathname, window.location.search, window.location.hash));
      return;
    }
    if (canSave) onAddToPlaylist();
  };

  const share = async () => {
    const url = new URL(watchPath, window.location.origin).toString();
    // The native sheet where there is one (phones); otherwise copy.
    if (typeof navigator.share === 'function') {
      setOpen(false);
      try {
        await navigator.share({ title: stream.title, url });
      } catch {
        /* dismissed */
      }
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => {
        setCopied(false);
        setOpen(false);
      }, 1200);
    } catch {
      setOpen(false);
      window.prompt(t('watch.copyLinkPrompt'), url);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`ts-iconbtn ts-cs-card__queue${saved ? ' is-on' : ''}`}
        onClick={(e) => {
          e.preventDefault();
          setOpen((v) => !v);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('stream.moreActions')}
        title={t('stream.moreActions')}
      >
        <Icon name={saved ? 'check' : 'dots'} size={13} />
      </button>
      {mounted && open && coords
        ? createPortal(
            <div
              ref={attachMenu}
              role="menu"
              aria-label={t('stream.moreActions')}
              className="ts-card-menu"
              style={{ top: coords.top, left: coords.left, width: MENU_WIDTH }}
            >
              <button type="button" role="menuitem" onClick={save} disabled={!signedOut && !canSave}>
                <Icon name={saved ? 'check' : 'plus'} size={15} />
                <span>
                  {signedOut
                    ? t('stream.loginToAddToPlaylist')
                    : saved
                      ? t('stream.savedToPlaylistMenu')
                      : t('stream.addToPlaylist')}
                </span>
              </button>
              <button type="button" role="menuitem" onClick={share}>
                <Icon name="link" size={15} />
                <span aria-live="polite">{copied ? t('watch.copiedLink') : t('stream.shareLink')}</span>
              </button>
              {externalHref ? (
                <a
                  role="menuitem"
                  href={externalHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setOpen(false)}
                >
                  <Icon name="play" size={15} />
                  <span>{t('watch.externalOnPlatform', { platform: platformLabel(stream.platform) })}</span>
                </a>
              ) : null}
              <a role="menuitem" href={`/channel/${stream.channel.slug}`} onClick={() => setOpen(false)}>
                <Icon name="chevR" size={15} />
                <span>{t('stream.goToChannel', { name: stream.channel.displayName })}</span>
              </a>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
