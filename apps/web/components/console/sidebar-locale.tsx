'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/components/i18n-provider';
import { useViewer } from '@/components/auth/viewer-provider';
import { saveAccountLanguageAction } from '@/lib/actions/profile';
import { LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE, LOCALE_OPTIONS, type Locale } from '@/lib/i18n';
import { LOCALE_CHANGE_EVENT } from '@/lib/i18n-cookie';
import { Icon } from './icon';

const EXPLICIT_LOCALE_PREFIX = /^\/(zh-Hant|zh-Hans|ja|en)(\/.*)?$/;

/** Writes the choice in the browser; returns the new URL for a /<locale>/ page. */
function applyClientLocale(next: Locale): string | null {
  document.cookie = `${LOCALE_COOKIE}=${next}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE}; SameSite=Lax`;
  document.documentElement.lang = next;
  window.dispatchEvent(new Event(LOCALE_CHANGE_EVENT));
  // The real address bar, not usePathname: that can expose an internal rewrite.
  const match = EXPLICIT_LOCALE_PREFIX.exec(window.location.pathname);
  if (!match) return null;
  return `/${next}${match[2] ?? ''}${window.location.search}${window.location.hash}`;
}

/** Fixed-position box for the portalled menu: above the globe, right-aligned. */
interface Anchor {
  right: number;
  bottom: number;
}

/**
 * Globe button in the Feedback + Updates row of the rail foot and the mobile
 * menu foot. It opens a small menu of the four languages, styled and keyed
 * like the account menu below it, and portalled to <body> for the same reason
 * (the BGM player sits above the rail's stacking context). The sidebar is
 * not mounted on /watch, so this menu never covers a Twitch player there.
 *
 * Render depends on locale only (shared TEMP-UNCACHE HTML stays session-free).
 * A signed-in change also saves the account language, as /settings does.
 */
export function SidebarLocale({ variant = 'rail' }: { variant?: 'rail' | 'sheet' }) {
  const { locale, t } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const { supabaseUserId } = useViewer();
  // Names the choice until the refreshed page brings the new locale.
  const [chosen, setChosen] = useState<Locale | null>(null);
  if (chosen !== null && chosen === locale) setChosen(null);
  const shown = chosen ?? locale;
  const label = t('app.languageNavAria');
  const current = LOCALE_OPTIONS.find((option) => option.value === shown)?.label ?? shown;

  // The rail persists across navigation, so the menu remembers the path it
  // was opened on: a route change closes it without an effect.
  const [openedOn, setOpenedOn] = useState<string | null>(null);
  const open = openedOn !== null && openedOn === pathname;
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocus = useRef(false);

  const closeAndRestoreFocus = useCallback(() => {
    setOpenedOn(null);
    buttonRef.current?.focus();
  }, []);

  const measure = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor({
      right: Math.max(8, window.innerWidth - rect.right),
      bottom: window.innerHeight - rect.top + 6,
    });
  }, []);

  // Measure before paint so the menu never renders at a stale position.
  useLayoutEffect(() => {
    if (open) measure();
  }, [open, measure]);

  // Focus the checked language once the portal has mounted.
  useLayoutEffect(() => {
    if (!open || !anchor || !pendingFocus.current) return;
    pendingFocus.current = false;
    menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [open, anchor]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpenedOn(null);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') closeAndRestoreFocus();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('focusin', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('focusin', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [open, measure, closeAndRestoreFocus]);

  function selectLocale(next: Locale) {
    closeAndRestoreFocus();
    if (next === shown) return;
    setChosen(next);
    const explicitTarget = applyClientLocale(next);
    // Change-only, one bounded write; failure leaves the cookie in charge.
    if (supabaseUserId !== null) void saveAccountLanguageAction(next).catch(() => {});
    if (explicitTarget) {
      router.push(explicitTarget);
      return;
    }
    router.refresh();
  }

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    } else if (event.key === 'Tab') {
      // The portal is at the end of <body>; return beside the globe first.
      closeAndRestoreFocus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      (event.key === 'Home' ? items[0] : items[items.length - 1])?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    }
  };

  const menu =
    open && anchor ? (
      <div
        ref={menuRef}
        className={`ts-cs-account-menu ts-cs-lang-menu ts-cs-lang-menu--${variant}`}
        role="menu"
        aria-label={label}
        style={anchor}
        onKeyDown={onMenuKeyDown}
      >
        {LOCALE_OPTIONS.map((option) => {
          const checked = option.value === shown;
          return (
            <button
              key={option.value}
              type="button"
              className="ts-cs-account-menu__item ts-cs-lang-menu__item"
              role="menuitemradio"
              aria-checked={checked}
              lang={option.value}
              tabIndex={-1}
              onClick={() => selectLocale(option.value)}
            >
              <span>{option.label}</span>
              {checked ? <Icon name="check" size={14} className="ts-cs-lang-menu__check" /> : null}
            </button>
          );
        })}
      </div>
    ) : null;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`ts-cs-lang ts-cs-lang--${variant}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={`${label}: ${current}`}
        onClick={() => {
          pendingFocus.current = !open;
          setOpenedOn(open ? null : pathname);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          if (open) {
            menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
            return;
          }
          pendingFocus.current = true;
          setOpenedOn(pathname);
        }}
      >
        <Icon name="globe" size={variant === 'sheet' ? 16 : 14} />
      </button>
      {menu && typeof document !== 'undefined' ? createPortal(menu, document.body) : null}
    </>
  );
}
