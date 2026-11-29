'use client';

import { usePathname, useRouter } from 'next/navigation';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import {
  normalizeHeaderPath,
  resolveHeaderBackAction,
  showsHeaderBack,
} from '@/lib/header-back';

/** Mobile back navigation with a safe section fallback for cold shared links. */
export function HeaderBackButton() {
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  const { t } = useI18n();
  const path = normalizeHeaderPath(pathname);
  if (!showsHeaderBack(path)) return null;

  return (
    <button
      type="button"
      className="ts-header-back"
      aria-label={t('app.backAria')}
      onClick={() => {
        const action = resolveHeaderBackAction(path, window.history.state, window.location.href);
        switch (action.kind) {
          case 'back':
            router.back();
            return;
          case 'replace':
            router.replace(action.href);
            return;
          default: {
            const _exhaustive: never = action;
            return _exhaustive;
          }
        }
      }}
    >
      <Icon name="chevL" size={20} />
    </button>
  );
}
