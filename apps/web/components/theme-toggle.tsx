'use client';

import type { ReactNode } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { THEME_MODES, useTheme, type ThemeMode } from '@/components/theme-provider';

const THEME_GLYPHS: Record<ThemeMode, ReactNode> = {
  dark: <path d="M20.5 14.5A8 8 0 1 1 9.5 3.5a7 7 0 0 0 11 11Z" />,
  light: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2M12 19v2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M3 12h2M19 12h2M5.6 18.4 7 17M17 7l1.4-1.4" />
    </>
  ),
  system: (
    <>
      <rect x="3" y="4" width="18" height="14" rx="2" />
      <path d="M8 21h8M12 18v3" />
    </>
  ),
};

function ThemeGlyphs({ mode }: { mode: ThemeMode }) {
  return (
    <span className="ts-theme-toggle__icons" aria-hidden="true">
      {THEME_MODES.map((item) => (
        <span
          key={item}
          className="ts-theme-toggle__icon-wrap"
          data-active={mode === item ? 'true' : 'false'}
        >
          <svg
            className="ts-theme-toggle__icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {THEME_GLYPHS[item]}
          </svg>
        </span>
      ))}
    </span>
  );
}

/**
 * Presentation for the persistent theme controller: icon in the signed-out
 * header, row in account menus. Mounting a control never adds a System
 * listener or persists the preference; every surface shares the same state.
 */
export function ThemeToggle({ variant = 'icon' }: { variant?: 'icon' | 'row' } = {}) {
  const { t } = useI18n();
  const { mode, hydrated, cycle } = useTheme();

  const label =
    mode === 'light' ? t('theme.modeLight')
    : mode === 'dark' ? t('theme.modeDark')
    : t('theme.modeSystem');
  const aria = `${t('theme.label')}: ${label}`;
  const ready = hydrated ? 'true' : 'false';

  if (variant === 'row') {
    return (
      <button
        type="button"
        onClick={cycle}
        className="ts-cs-account-menu__item ts-theme-toggle ts-theme-toggle--row"
        role="menuitem"
        tabIndex={-1}
        aria-label={aria}
        data-mode={mode}
        data-ready={ready}
      >
        <ThemeGlyphs mode={mode} />
        <span>{t('theme.label')}</span>
        <span className="ts-cs-account-menu__value">{label}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={cycle}
      className="ts-theme-toggle"
      aria-label={aria}
      title={aria}
      data-mode={mode}
      data-ready={ready}
    >
      <ThemeGlyphs mode={mode} />
      {/* Hidden in the desktop header (icon-only 36px button); revealed by the
          collapsed header dropdown, where an unlabelled cycling icon is
          indistinguishable from the watch-toolbar rows around it. */}
      <span className="ts-theme-toggle__text">
        <span>{t('theme.label')}</span>
        <span className="ts-theme-toggle__text-value">{label}</span>
      </span>
    </button>
  );
}
