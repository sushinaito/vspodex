'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { useViewer } from '@/components/auth/viewer-provider';
import './home-intro-strip.css';

export const HOME_INTRO_DISMISSED_KEY = 'ts-home-intro-dismissed';
const DISMISS_EVENT = 'ts-home-intro-dismissed-change';

function subscribe(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === HOME_INTRO_DISMISSED_KEY) onStoreChange();
  };
  window.addEventListener(DISMISS_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(DISMISS_EVENT, onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

function getClientSnapshot(): 'show' | 'dismissed' | 'ssr' {
  try {
    return window.localStorage.getItem(HOME_INTRO_DISMISSED_KEY) === '1' ? 'dismissed' : 'show';
  } catch {
    return 'show';
  }
}

function getServerSnapshot(): 'show' | 'dismissed' | 'ssr' {
  return 'ssr';
}

/**
 * Dismissible 1-line first-visit value strip on Home.
 *
 * Returns `null` during SSR so shared TEMP-UNCACHE CDN HTML is 100% untouched.
 * Only shown after client hydration for signed-out visitors who have not
 * dismissed it yet.
 */
export function HomeIntroStrip() {
  const { t } = useI18n();
  const { supabaseUserId, ready } = useViewer();
  const status = useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot);

  const dismiss = useCallback(() => {
    try {
      window.localStorage.setItem(HOME_INTRO_DISMISSED_KEY, '1');
      window.dispatchEvent(new Event(DISMISS_EVENT));
    } catch {
      // ignore
    }
  }, []);

  if (status !== 'show' || !ready || supabaseUserId !== null) return null;

  return (
    <div className="ts-home-intro" role="note">
      <span className="ts-home-intro__text">{t('home.introStrip')}</span>
      <button
        type="button"
        className="ts-home-intro__close"
        onClick={dismiss}
        aria-label={t('home.introDismiss')}
        title={t('home.introDismiss')}
      >
        ×
      </button>
    </div>
  );
}
