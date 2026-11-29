'use client';

import { useI18n } from '@/components/i18n-provider';
import { useChatTheme, type ChatTheme } from './_chat-iframe';
import { useChatCollapsed } from './_chat-collapse';

/**
 * Chat theme toggle for the mobile details row. Desktop keeps the same toggle
 * in the chat toolbar; mobile has no toolbar because the panel tabs already
 * frame the chat.
 */
export function ChatThemeButton({ className }: { className?: string }) {
  const { t } = useI18n();
  const [theme, toggle] = useChatTheme();
  const label = theme === 'dark' ? t('watch.chatThemeToLight') : t('watch.chatThemeToDark');
  return (
    <button
      type="button"
      className={`ts-watch-action${className ? ` ${className}` : ''}`}
      aria-label={label}
      title={label}
      onClick={toggle}
    >
      <ChatThemeIcon theme={theme} />
      <span>{t('watch.chatTheme')}</span>
    </button>
  );
}

/**
 * Restore control shown at the top of the aside while chat is collapsed in
 * the default layout. Theater and multi-view hide the aside, so the header
 * offers the same restore there (`WatchQuickActions`).
 */
export function ChatRestoreBar() {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useChatCollapsed();
  if (!collapsed) return null;
  return (
    <div className="ts-chat-restore">
      <span>{t('watch.chatCollapsedHint')}</span>
      <button type="button" className="ts-watch-action" onClick={() => setCollapsed(false)} aria-label={t('watch.showChatAria')}>
        {t('watch.showChat')}
      </button>
    </div>
  );
}

/** Shows the mode a click switches TO: a sun while dark, a moon while light. */
export function ChatThemeIcon({ theme }: { theme: ChatTheme }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {theme === 'dark' ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
        </>
      ) : (
        <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />
      )}
    </svg>
  );
}
