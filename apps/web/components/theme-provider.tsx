'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { updateThemeAction } from '@/lib/actions/profile';
import { accentOn } from '@/lib/accent-on';
import { DEFAULT_ACCENT } from '@/lib/brand';
import { suppressThemeTransitions } from '@/lib/theme-transitions';

type Theme = 'dark' | 'light';
type SavedAppearance = { theme: Theme; accent: string | null };
type AccentStyle = { accent: string; on: string };
export type ThemeMode = 'light' | 'dark' | 'system';
export const THEME_MODES: readonly ThemeMode[] = ['light', 'dark', 'system'];
const STORAGE_KEY = 'ts-theme-mode';
const THEME_COOKIE = 'theme';
const THEME_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
const SYSTEM_MEDIA = '(prefers-color-scheme: dark)';

function resolveSystem(): Theme {
  if (typeof window.matchMedia !== 'function') return 'dark';
  return window.matchMedia(SYSTEM_MEDIA).matches ? 'dark' : 'light';
}

function readStoredMode(): ThemeMode | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // Storage is best effort; the pre-paint document theme remains usable.
  }
  return null;
}

function writeStoredMode(mode: ThemeMode) {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Preserve this controller's same-tab choice even when storage fails.
  }
}

function showTheme(theme: Theme) {
  if (document.documentElement.dataset.theme === theme) return;
  suppressThemeTransitions();
  document.documentElement.dataset.theme = theme;
}

function showAccent(value: AccentStyle) {
  const style = document.documentElement.style;
  if (value.accent) style.setProperty('--ts-accent', value.accent);
  else style.removeProperty('--ts-accent');
  if (value.on) style.setProperty('--ts-accent-on', value.on);
  else style.removeProperty('--ts-accent-on');
}

const ThemeContext = createContext<{
  mode: ThemeMode;
  hydrated: boolean;
  cycle: () => void;
  setMode: (next: ThemeMode) => void;
  beginAppearanceSave: () => (saved?: SavedAppearance) => void;
  adoptAccent: (accent: string | null) => void;
  previewAccent: (accent: string) => () => void;
  previewTheme: (theme: Theme) => () => void;
} | null>(null);

/** One controller in PersistentChrome, independent of auth, routes and menus. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>('dark');
  const [hydrated, setHydrated] = useState(false);
  const currentMode = useRef<ThemeMode>('dark');
  const resolvedTheme = useRef<Theme | null>(null);
  const persistenceBaseline = useRef<Theme | null>(null);
  const pendingSaves = useRef(0);
  const selectionRevision = useRef(0);
  const preview = useRef<{ theme: Theme } | null>(null);
  const accentBaseline = useRef<AccentStyle | null>(null);
  const accentPreview = useRef<AccentStyle | null>(null);

  const changeMode = useCallback((next: ThemeMode) => {
    currentMode.current = next;
    setMode(next);
  }, []);

  useEffect(() => {
    // ThemeScript has already applied the cookie before first paint. Treat
    // that resolved value as synchronized, so hydration doesn't rewrite it.
    const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    resolvedTheme.current = current;
    persistenceBaseline.current = current;
    changeMode(readStoredMode() ?? current);
    setHydrated(true);
  }, [changeMode]);

  const applyResolved = useCallback((next: Theme) => {
    resolvedTheme.current = next;
    showTheme(preview.current?.theme ?? next);
    // Next serializes server actions. Never queue a stale System write behind
    // Appearance; settlement reconciles only the latest effective preference.
    if (pendingSaves.current > 0 || persistenceBaseline.current === next) return;
    persistenceBaseline.current = next;
    // Stamp client cookie immediately so ThemeScript matches on reload even if
    // the server action is offline/slow, then let updateThemeAction sync DB.
    try {
      document.cookie = `${THEME_COOKIE}=${next}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE}; SameSite=Lax`;
    } catch {
      // ignore
    }
    // Keep the local UI usable if persistence is unavailable; no retry loop.
    void updateThemeAction(next).catch(() => {});
  }, []);

  const adoptAccent = useCallback((accent: string | null) => {
    const saved = accent ? { accent, on: accentOn(accent) } : { accent: '', on: '' };
    accentBaseline.current = saved;
    // The action can settle after its form unmounts. A newer live preview
    // keeps the document until its cleanup restores this saved result.
    showAccent(accentPreview.current ?? saved);
  }, []);

  const previewAccent = useCallback((accent: string) => {
    if (!accentPreview.current) {
      const style = document.documentElement.style;
      accentBaseline.current = {
        accent: style.getPropertyValue('--ts-accent'),
        on: style.getPropertyValue('--ts-accent-on'),
      };
    }
    const current = { accent, on: accentOn(accent) };
    accentPreview.current = current;
    showAccent(current);
    return () => {
      if (accentPreview.current !== current) return;
      accentPreview.current = null;
      if (accentBaseline.current) showAccent(accentBaseline.current);
    };
  }, []);

  const beginAppearanceSave = useCallback(() => {
    const revision = selectionRevision.current;
    pendingSaves.current++;
    let settled = false;
    return (saved?: SavedAppearance) => {
      if (settled) return;
      settled = true;
      pendingSaves.current--;
      if (saved) {
        const savedTheme = saved.theme;
        adoptAccent(saved.accent ?? DEFAULT_ACCENT);
        persistenceBaseline.current = savedTheme;
        // System notifications aren't new explicit choices. The submitted
        // Appearance choice replaces System, but a later user choice wins.
        if (selectionRevision.current === revision) {
          changeMode(savedTheme);
          writeStoredMode(savedTheme);
          resolvedTheme.current = savedTheme;
        }
      }
      // On failure retain the mode; on success adopt without an echo. A newer
      // explicit choice or deferred System change needs at most one write.
      if (resolvedTheme.current) applyResolved(resolvedTheme.current);
    };
  }, [applyResolved, changeMode, adoptAccent]);

  const previewTheme = useCallback((theme: Theme) => {
    const current = { theme };
    preview.current = current;
    showTheme(theme);
    return () => {
      if (preview.current !== current) return;
      preview.current = null;
      if (resolvedTheme.current) showTheme(resolvedTheme.current);
    };
  }, []);

  useEffect(() => {
    if (!hydrated || mode !== 'system' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(SYSTEM_MEDIA);
    const apply = () => {
      if (currentMode.current === 'system') applyResolved(mq.matches ? 'dark' : 'light');
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [hydrated, mode, applyResolved]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      const raw = event.newValue;
      const next: ThemeMode = raw === 'light' || raw === 'dark' || raw === 'system'
        ? raw
        : persistenceBaseline.current ?? 'dark';
      const resolved = next === 'system' ? resolveSystem() : next;
      selectionRevision.current++;
      changeMode(next);
      // The writing tab owns persistence. Update all local consumers without
      // echoing its action, including when System resolves to a new color.
      persistenceBaseline.current = resolved;
      applyResolved(resolved);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [applyResolved, changeMode]);

  const setModeChoice = useCallback((next: ThemeMode) => {
    selectionRevision.current++;
    changeMode(next);
    writeStoredMode(next);
    applyResolved(next === 'system' ? resolveSystem() : next);
  }, [applyResolved, changeMode]);

  const cycle = useCallback(() => {
    const next = THEME_MODES[(THEME_MODES.indexOf(currentMode.current) + 1) % THEME_MODES.length] ?? 'light';
    setModeChoice(next);
  }, [setModeChoice]);

  const value = useMemo(
    () => ({ mode, hydrated, cycle, setMode: setModeChoice, beginAppearanceSave, previewTheme, adoptAccent, previewAccent }),
    [mode, hydrated, cycle, setModeChoice, beginAppearanceSave, previewTheme, adoptAccent, previewAccent],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const theme = useContext(ThemeContext);
  if (!theme) throw new Error('ThemeToggle requires the persistent ThemeProvider');
  return theme;
}
