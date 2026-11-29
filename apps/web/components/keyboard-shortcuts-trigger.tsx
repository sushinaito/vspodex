'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GlassBackdrop } from '@/components/glass-backdrop';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import { playbackBridge, usePlaybackState } from '@/components/music/playback-bridge';
import { hasActiveFocusTrap, useFocusTrap } from '@/components/use-focus-trap';
import { useHydrated } from '@/components/use-hydrated';

export function isInteractiveTarget(el: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (
    tag === 'INPUT'
    || tag === 'TEXTAREA'
    || tag === 'SELECT'
    || tag === 'BUTTON'
    || tag === 'A'
    || tag === 'SUMMARY'
    || tag === 'OPTION'
  ) {
    return true;
  }
  if (el.isContentEditable) return true;
  if (
    el.closest?.(
      'button, a, [role="button"], [role="slider"], [role="tab"], [role="menuitem"], [role="checkbox"], summary, [tabindex]:not([tabindex="-1"])',
    )
  ) {
    return true;
  }
  return false;
}

export function KeyboardShortcutsTrigger() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const mounted = useHydrated();
  const playlists = useMusicPlaylists();
  const playback = usePlaybackState();
  const prevVolumeRef = useRef(playback.volume > 0 ? playback.volume : 60);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  // Focus in on open (close button), Tab cycles inside, focus restored on
  // close — shared with the other dialogs via the hook.
  const dialogRef = useFocusTrap<HTMLDivElement>(open, { initialFocus: closeBtnRef });

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  // Update stored volume memory when volume is actively changing above 0
  useEffect(() => {
    if (playback.volume > 0) {
      prevVolumeRef.current = playback.volume;
    }
  }, [playback.volume]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;

      // While the dialog is open only Escape is ours; Tab is handled by the
      // focus trap, and no global shortcut may fire underneath a modal.
      if (open) {
        if (e.key === 'Escape') {
          e.preventDefault();
          close();
        }
        return;
      }

      // If user is focused on any interactive control, skip global shortcuts
      if (isInteractiveTarget(e.target)) return;

      // '?' opens shortcuts help dialog — unless another dialog already traps
      // focus (the AI-subtitle notice, the mobile sheet). Clicking prose
      // inside one drops focus to <body>, which passes the check above; this
      // dialog would then open underneath it and fight it for Tab.
      if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (!hasActiveFocusTrap()) setOpen(true);
        return;
      }

      // Media keys: Space or 'k' / 'K' toggles BGM play/pause
      if ((e.key === ' ' || e.key.toLowerCase() === 'k') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === ' ') e.preventDefault();
        playbackBridge.togglePlay();
        return;
      }

      // 'm' / 'M' toggles mute, remembering previous volume level
      if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (playback.volume > 0) {
          prevVolumeRef.current = playback.volume;
          playbackBridge.setVolume(0);
        } else {
          playbackBridge.setVolume(prevVolumeRef.current > 0 ? prevVolumeRef.current : 60);
        }
        playbackBridge.commitVolume();
        return;
      }

      // '[' plays previous track
      if (e.key === '[' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (playbackBridge.previous()) return;
        if (playback.trackId) {
          const prev = playlists.getPreviousTrack(playback.trackId);
          if (prev) playlists.playTrack(prev, playlists.activePlaylistId);
        }
        return;
      }

      // ']' plays next track
      if (e.key === ']' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (playbackBridge.next()) return;
        if (playback.trackId) {
          const next = playlists.getNextTrack(playback.trackId, { userInitiated: true });
          if (next) playlists.playTrack(next, playlists.activePlaylistId);
        }
        return;
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, close, playback.volume, playback.trackId, playlists]);

  if (!mounted || !open) return null;

  const isApple = typeof navigator !== 'undefined' && /(Mac|iPhone|iPod|iPad)/i.test(navigator.platform || navigator.userAgent);
  const cmdKeyLabel = isApple ? '⌘' : 'Ctrl';

  return createPortal(
    <div
      className="ts-shortcuts-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('shortcuts.title')}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div ref={dialogRef} className="ts-shortcuts-dialog ts-glass">
        <GlassBackdrop blur={16} strength={24} />
        <div className="ts-shortcuts-header">
          <div className="ts-shortcuts-title">
            <Icon name="sliders" size={16} />
            <span>{t('shortcuts.title')}</span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={close}
            className="ts-shortcuts-close"
            aria-label={t('shortcuts.close')}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
        <div className="ts-shortcuts-body">
          <div className="ts-shortcuts-section">
            <div className="ts-shortcuts-section-label">{t('shortcuts.sectionMedia')}</div>
            <div className="ts-shortcuts-row">
              <span className="ts-shortcuts-desc">{t('shortcuts.playPause')}</span>
              <div className="ts-shortcuts-keys">
                <kbd className="ts-kbd">Space</kbd>
                <span className="ts-shortcuts-or">/</span>
                <kbd className="ts-kbd">K</kbd>
              </div>
            </div>
            <div className="ts-shortcuts-row">
              <span className="ts-shortcuts-desc">{t('shortcuts.prevTrack')}</span>
              <div className="ts-shortcuts-keys">
                <kbd className="ts-kbd">[</kbd>
              </div>
            </div>
            <div className="ts-shortcuts-row">
              <span className="ts-shortcuts-desc">{t('shortcuts.nextTrack')}</span>
              <div className="ts-shortcuts-keys">
                <kbd className="ts-kbd">]</kbd>
              </div>
            </div>
            <div className="ts-shortcuts-row">
              <span className="ts-shortcuts-desc">{t('shortcuts.mute')}</span>
              <div className="ts-shortcuts-keys">
                <kbd className="ts-kbd">M</kbd>
              </div>
            </div>
          </div>

          <div className="ts-shortcuts-section">
            <div className="ts-shortcuts-section-label">{t('shortcuts.sectionNav')}</div>
            <div className="ts-shortcuts-row">
              <span className="ts-shortcuts-desc">{t('shortcuts.search')}</span>
              <div className="ts-shortcuts-keys">
                <kbd className="ts-kbd">{cmdKeyLabel}</kbd>
                <kbd className="ts-kbd">K</kbd>
                <span className="ts-shortcuts-or">/</span>
                <kbd className="ts-kbd">/</kbd>
              </div>
            </div>
            <div className="ts-shortcuts-row">
              <span className="ts-shortcuts-desc">{t('shortcuts.help')}</span>
              <div className="ts-shortcuts-keys">
                <kbd className="ts-kbd">?</kbd>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
