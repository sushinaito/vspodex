'use client';

import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useViewer } from '@/components/auth/viewer-provider';
import { useLoginHref } from '@/components/auth/use-login-href';
import { HoverableLink } from '@/components/hoverable-link';
import { useI18n } from '@/components/i18n-provider';
import { ThemeToggle } from '@/components/theme-toggle';
import { avatarAt } from '@/lib/img';
import { Icon } from './icon';

export interface AccountUser {
  displayName: string;
  avatarUrl: string | null;
  isAdmin: boolean;
}

/** `header` is the compact avatar button in the site header; its menu opens downward. */
type Variant = 'rail' | 'sheet' | 'header';

/** Fixed-position box for the portalled menu, measured from the button. */
interface Anchor {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
  width?: number;
}

type AccountRenderState = 'reserve' | 'skeleton' | 'view';

/**
 * Which of the three account-foot renders applies. Pure so the staging is
 * testable without a DOM.
 *
 * - `reserve`: nothing is known yet (the pre-hydration cookie read) — hold an
 *   empty box.
 * - `view` with no user: the cookie says anonymous — show "log in" NOW rather
 *   than waiting out a profile round-trip anonymous visitors never make.
 * - `skeleton`: signed in, but the name/avatar are still in flight and no
 *   cached copy exists — an avatar-shaped shimmer, never a "log in" flash.
 * - `view` with a user: profile in hand (cached seed or settled answer), or
 *   the generic account row when a signed-in read settled without one — see
 *   `accountViewUser`. A signed-in identity never renders the login button.
 */
export function accountRenderState(v: {
  ready: boolean;
  signedIn: boolean;
  hasProfile: boolean;
  profileReady: boolean;
}): AccountRenderState {
  if (!v.ready) return 'reserve';
  if (!v.signedIn) return 'view';
  if (v.hasProfile) return 'view';
  return v.profileReady ? 'view' : 'skeleton';
}

/**
 * The row to paint once `accountRenderState` says `view`. Signed in with no
 * profile in hand (the startup read degraded and nothing was cached) is still
 * signed in: paint a generic account row that reaches settings and sign-out,
 * rather than inviting the visitor to log in again.
 */
export function accountViewUser(
  profile: { displayName: string; avatarUrl: string | null; isAdmin: boolean } | null,
  signedIn: boolean,
  fallbackName: string,
): AccountUser | null {
  if (profile) {
    return {
      displayName: profile.displayName,
      avatarUrl: avatarAt(profile.avatarUrl, 64) ?? null,
      isAdmin: profile.isAdmin,
    };
  }
  return signedIn ? { displayName: fallbackName, avatarUrl: null, isAdmin: false } : null;
}

/**
 * Account block at the foot of the console sidebar and of the mobile menu
 * sheet. Signed out it is a single login button; signed in it is one 44px row
 * that opens a menu upward with admin, settings, theme and sign-out.
 *
 * Sign-out is deliberately behind the menu rather than sitting permanently
 * under "settings" in a rail people click dozens of times a day.
 *
 * Auth resolves on the client through `useViewer()`, for the same reason
 * `<HeaderUserSlot>` does: a `getSession()` anywhere in a route's tree — even
 * inside a `<Suspense>` boundary — makes the whole route dynamic, which is what
 * kept the site on `cache-control: no-store`. The rail is mounted by the chrome
 * on every Console page, so reading the session here would un-cache all of them.
 *
 * The resolution is staged (see `accountRenderState`) so the block settles as
 * soon as the cookie answers "signed in?" instead of gating everything on the
 * profile round-trip. Every stage keeps the row's height:
 * `--ts-rail-account-h` is what the docked BGM player's `bottom` is computed
 * from, so a zero-height stage would leave the player floating over a gap.
 */
export function SidebarAccount({ variant = 'rail' }: { variant?: Variant }) {
  const { ready, supabaseUserId, profile, profileReady } = useViewer();
  const { t } = useI18n();
  const state = accountRenderState({
    ready,
    signedIn: supabaseUserId !== null,
    hasProfile: profile !== null,
    profileReady,
  });
  if (state === 'reserve') return <span className="ts-cs-account-placeholder" aria-hidden />;
  if (state === 'skeleton') {
    return (
      <span className={`ts-cs-account ts-cs-account--${variant} ts-cs-account--skeleton`} aria-hidden>
        <span className="ts-cs-account__initial" />
        <span className="ts-cs-account__name-skeleton" />
      </span>
    );
  }
  return (
    <SidebarAccountView
      user={accountViewUser(profile, supabaseUserId !== null, t('auth.account'))}
      variant={variant}
    />
  );
}

/**
 * The markup and menu behaviour, with the viewer passed in — so it renders
 * without the provider (tests) and the connected wrapper stays a thin adapter.
 *
 * The menu is portalled to <body> rather than positioned inside the rail:
 * `.ts-cs-sidebar` is `position: sticky`, which always creates a stacking
 * context, so a nested popover cannot paint above the body-level BGM player
 * (`.ts-music-player`, z-index 41 docked / 60 floating) — and the player sits
 * directly on top of the account row, so the two overlap exactly.
 */
export function SidebarAccountView({
  user,
  variant = 'rail',
}: {
  user: AccountUser | null;
  variant?: Variant;
}) {
  const { t } = useI18n();
  const pathname = usePathname();
  const login = useLoginHref();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocus = useRef<'first' | 'last' | null>(null);

  const focusEdge = useCallback((edge: 'first' | 'last') => {
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    (edge === 'first' ? items?.[0] : items?.[items.length - 1])?.focus();
  }, []);

  const closeAndRestoreFocus = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    } else if (event.key === 'Tab') {
      // The portal is at the end of body. Return to the trigger before the
      // browser's native Tab move so focus continues beside it in page order.
      closeAndRestoreFocus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusEdge(event.key === 'Home' ? 'first' : 'last');
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      const index = items.indexOf(document.activeElement as HTMLElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    } else if (event.key === ' ' && document.activeElement instanceof HTMLAnchorElement) {
      event.preventDefault();
      document.activeElement.click();
    }
  };

  const measure = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor(
      variant === 'header'
        ? { top: rect.bottom + 6, right: Math.max(8, window.innerWidth - rect.right) }
        : { left: rect.left, bottom: window.innerHeight - rect.top + 6, width: rect.width },
    );
  }, [variant]);

  // Measure before paint so the menu never renders at a stale position.
  useLayoutEffect(() => {
    if (!open) return;
    measure();
  }, [open, measure]);

  // The first open mounts the portal only after its anchor is measured. Do
  // not refocus it on scroll/resize or steal focus after a theme update.
  useLayoutEffect(() => {
    if (!open || !anchor || !pendingFocus.current) return;
    focusEdge(pendingFocus.current);
    pendingFocus.current = null;
  }, [open, anchor, focusEdge]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('focusin', onPointer);
    document.addEventListener('keydown', onKey);
    // Capture phase so the rail's own scroll container is caught too, not just
    // the window — the row is pinned to the rail's bottom edge, but a zoomed
    // viewport can still move it out from under the menu.
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('focusin', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [open, measure]);

  // The rail persists across navigation, so a menu left open would bleed into
  // the next route.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  if (!user) {
    return (
      <HoverableLink
        href={login.href}
        onClick={login.onClick}
        prefetch={false}
        className="ts-button-primary ts-cs-account__login"
      >
        {t('auth.login')}
      </HoverableLink>
    );
  }

  const initial = user.displayName.charAt(0).toUpperCase();

  const menu =
    open && anchor ? (
      <div
        ref={menuRef}
        className={`ts-cs-account-menu ts-cs-account-menu--${variant}`}
        role="menu"
        aria-label={t('nav.accountMenu')}
        style={anchor}
        onKeyDown={onMenuKeyDown}
        onClick={(event) => {
          const item = (event.target as Element).closest('[role="menuitem"]');
          // Leave native form submission intact: removing the form during the
          // submit button's click would cancel the browser's default action.
          if (item && !item.closest('form')) closeAndRestoreFocus();
        }}
      >
        {user.isAdmin && (
          <HoverableLink
            href="/admin"
            prefetch={false}
            className="ts-cs-account-menu__item"
            role="menuitem"
            tabIndex={-1}
          >
            <Icon name="grid" size={14} />
            <span>{t('nav.admin')}</span>
          </HoverableLink>
        )}
        <HoverableLink
          href="/settings"
          prefetch={false}
          className="ts-cs-account-menu__item"
          role="menuitem"
          tabIndex={-1}
        >
          <Icon name="sliders" size={14} />
          <span>{t('nav.settings')}</span>
        </HoverableLink>
        <HoverableLink
          href="/settings#settings-feedback"
          prefetch={false}
          className="ts-cs-account-menu__item"
          role="menuitem"
          tabIndex={-1}
        >
          <Icon name="note" size={14} />
          <span>{t('settings.navFeedback')}</span>
        </HoverableLink>
        <ThemeToggle variant="row" />
        <div className="ts-cs-account-menu__sep" role="separator" />
        <form action="/auth/sign-out" method="post">
          <button type="submit" className="ts-cs-account-menu__item" role="menuitem" tabIndex={-1}>
            <Icon name="signOut" size={14} />
            <span>{t('auth.logout')}</span>
          </button>
        </form>
      </div>
    ) : null;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`ts-cs-account ts-cs-account--${variant}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('nav.accountMenu')}
        onClick={() => {
          pendingFocus.current = open ? null : 'first';
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const edge = event.key === 'ArrowDown' ? 'first' : 'last';
          if (open) focusEdge(edge);
          else {
            pendingFocus.current = edge;
            setOpen(true);
          }
        }}
      >
        {user.avatarUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={user.avatarUrl}
            alt=""
            className="ts-cs-account__img"
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="ts-cs-account__initial" aria-hidden>
            {initial}
          </span>
        )}
        <span className="ts-cs-account__name">{user.displayName}</span>
        <span className="ts-cs-account__chev" aria-hidden>
          <Icon name={variant === 'header' ? 'chevD' : 'chevU'} size={13} />
        </span>
      </button>
      {menu && typeof document !== 'undefined' ? createPortal(menu, document.body) : null}
    </>
  );
}
