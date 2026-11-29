'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useWatchToolbarSlot } from './_toolbar-slot';
import { useI18n } from '@/components/i18n-provider';
import {
  MV_STATE_EVENT,
  dispatchMultiViewExit,
  dispatchMultiViewToggle,
  getLatestMultiViewState,
  type MultiViewState,
  type MultiViewStateEvent,
} from './_multi-view-signals';
import { useChatCollapsed } from './_chat-collapse';
import { readUiPrefs } from '@/lib/preferences/ui-prefs';

interface Props {
  hasChat: boolean;
}

const THEATER_KEY = 'watch:theaterMode';

type WatchLayout = 'default' | 'theater' | 'multi';

/**
 * Header controls for the watch page: one layout switch (default / theater /
 * multi-view) and, only while chat is collapsed in a full-viewport layout, a
 * "show chat" button. Collapsing chat and its theme live in the chat's own
 * toolbar (`<Chat>`); in the default layout the aside offers the restore.
 *
 * - **Theater** fills the viewport below the sticky header with the player on
 *   the left and the chat rail on the right. Applied as `theater-mode` on
 *   `<body>` and `#watch-shell` (CSS does the layout) and persisted to
 *   `localStorage`.
 *
 * - **Multi-view** implicitly takes the theater layout and replaces the single
 *   player with a tile grid. Its option toggles the candidate picker, and it
 *   reads as selected while tiles are mounted or the picker is open. Picking
 *   default or theater while tiles are mounted pauses multi-view
 *   (`MV_EXIT_EVENT`), so the picker can restore the same layout later. The
 *   explicit theater preference stays separate from the implicit one, so
 *   leaving multi-view never strands the viewer in a layout they didn't pick.
 *
 * - **Chat collapse** is applied as `chat-collapsed` on `#watch-shell` here,
 *   because this component is mounted exactly once per watch page. The state
 *   itself is shared through `useChatCollapsed`.
 *
 * Cross-tab sync via the `storage` event keeps watch tabs in step for theater
 * (chat collapse syncs inside its hook). Multi-view layout is per-tab on
 * purpose, so different windows can show different multi-view setups.
 */
export function WatchQuickActions({ hasChat }: Props) {
  const { t } = useI18n();
  const [chatCollapsed, setChatCollapsed] = useChatCollapsed();
  const [theaterMode, setTheaterMode] = useState(false);
  const [mvState, setMvState] = useState<MultiViewState | null>(null);

  // Skips the initial-mount localStorage write that would otherwise echo a
  // `null` newValue to other tabs before hydration has read the stored value.
  const persistTheaterRef = useRef(false);
  // Whether the current theater state is the viewer's own choice, which is
  // what `watch:theaterMode` remembers. A settings-page default (`on`/`off`)
  // is applied without overwriting it, like the chat-collapse default.
  const rememberTheaterRef = useRef(true);

  // Hydrate from stored preferences on mount: the settings page's theater
  // default, or (`last`) the layout this viewer used last time.
  useEffect(() => {
    const preferred = readUiPrefs().watchTheater;
    rememberTheaterRef.current = preferred === 'last';
    try {
      setTheaterMode(preferred === 'on'
        || (preferred === 'last' && window.localStorage.getItem(THEATER_KEY) === '1'));
    } catch {
      // localStorage may throw in private mode; ignore.
    }
    // Pull the latest multi-view state in case PlayerSurface mounted first.
    setMvState(getLatestMultiViewState());
  }, []);

  // Subscribe to multi-view state events.
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as MultiViewStateEvent;
      setMvState(ce.detail);
    };
    window.addEventListener(MV_STATE_EVENT, handler);
    return () => window.removeEventListener(MV_STATE_EVENT, handler);
  }, []);

  // The viewer's collapse preference governs single-stream, theater, and
  // multi-view layouts alike.
  useEffect(() => {
    const shell = document.getElementById('watch-shell');
    if (!shell) return;
    shell.classList.toggle('chat-collapsed', hasChat && chatCollapsed);
    return () => {
      shell.classList.remove('chat-collapsed');
    };
  }, [chatCollapsed, hasChat]);

  // Apply theater-mode class. Multi-view borrows the same layout class —
  // when MV is active, the watch shell goes fullscreen even if the user
  // didn't pick theater. Only the explicit theater preference is persisted;
  // the MV-implicit theater goes away when MV exits.
  useEffect(() => {
    const shell = document.getElementById('watch-shell');
    const body = document.body;
    const mvActive = mvState?.isActive ?? false;
    const layoutTheater = theaterMode || mvActive;
    if (layoutTheater) {
      shell?.classList.add('theater-mode');
      body.classList.add('theater-mode');
    } else {
      shell?.classList.remove('theater-mode');
      body.classList.remove('theater-mode');
    }
    if (persistTheaterRef.current && rememberTheaterRef.current) {
      try {
        if (theaterMode) {
          window.localStorage.setItem(THEATER_KEY, '1');
        } else {
          window.localStorage.removeItem(THEATER_KEY);
        }
      } catch {
        // ignore
      }
    } else {
      persistTheaterRef.current = true;
    }
    return () => {
      shell?.classList.remove('theater-mode');
      body.classList.remove('theater-mode');
    };
  }, [theaterMode, mvState?.isActive]);

  // Cross-tab sync for theater (multi-view stays per-tab).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEATER_KEY) setTheaterMode(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Exit explicit theater mode on Escape. Multi-view drives its own implicit
  // theater and the multi-view panel owns its own Escape (the panel closes;
  // MV stays active), so leave Escape to the panel handler while MV is on.
  useEffect(() => {
    if (!theaterMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (mvState?.isActive) return;
      if (e.defaultPrevented) return;
      rememberTheaterRef.current = true;
      setTheaterMode(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [theaterMode, mvState?.isActive]);

  const slot = useWatchToolbarSlot();

  const mvAvailable = mvState?.isAvailable ?? false;
  const mvActive = mvState?.isActive ?? false;
  const mvPanelOpen = mvState?.panelOpen ?? false;
  const mvSecondary = mvState?.secondaryCount ?? 0;
  const mvLimit = mvState?.secondaryLimit ?? 5;
  const mvTotal = Math.min(mvSecondary + 1, mvLimit + 1);
  const mvLabel = mvActive
    ? t('watch.multiViewManageActive', { count: mvTotal })
    : t('watch.multiViewOpenMenu', { count: mvLimit + 1 });
  const layout: WatchLayout = mvActive ? 'multi' : theaterMode ? 'theater' : 'default';
  // While the picker is open it owns the selection, even before a tile mounts.
  const selected: WatchLayout = mvPanelOpen ? 'multi' : layout;

  const pickSingle = (next: 'default' | 'theater') => {
    // Selected IDs may still be waiting for discovery to resolve their tiles.
    if (mvActive || (mvState?.selectedCount ?? 0) > 0) dispatchMultiViewExit();
    else if (mvPanelOpen) dispatchMultiViewToggle();
    rememberTheaterRef.current = true;
    setTheaterMode(next === 'theater');
  };

  if (!slot) return null;
  return createPortal(
    <>
      <div className="ts-watch-layout" role="group" aria-label={t('watch.layoutLabel')}>
        <button
          type="button"
          className="ts-watch-layout__option"
          data-quick-action="default"
          aria-pressed={selected === 'default'}
          aria-label={t('watch.layoutDefault')}
          title={t('watch.layoutDefault')}
          onClick={() => pickSingle('default')}
        >
          <DefaultLayoutIcon />
        </button>
        <button
          type="button"
          className="ts-watch-layout__option"
          data-quick-action="theater"
          aria-pressed={selected === 'theater'}
          aria-label={t('watch.theaterMode')}
          title={t('watch.theaterMode')}
          onClick={() => pickSingle('theater')}
        >
          <TheaterIcon />
        </button>
        {mvAvailable && (
          <button
            type="button"
            className="ts-watch-layout__option"
            data-quick-action="multiview"
            aria-pressed={selected === 'multi'}
            aria-label={mvLabel}
            title={mvLabel}
            onClick={() => dispatchMultiViewToggle()}
          >
            <GridIcon />
            {mvActive && <span className="ts-watch-layout__count">{mvTotal}</span>}
          </button>
        )}
      </div>
      {hasChat && chatCollapsed && layout !== 'default' && (
        <button
          type="button"
          className="ts-watch-action"
          data-quick-action="chat"
          aria-label={t('watch.showChatAria')}
          onClick={() => setChatCollapsed(false)}
        >
          <ChatIcon />
          <span>{t('watch.showChat')}</span>
        </button>
      )}
    </>,
    slot,
  );
}

const iconProps = {
  viewBox: '0 0 24 24',
  width: 18,
  height: 18,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};

function DefaultLayoutIcon() {
  return (
    <svg {...iconProps}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M15 5v14" />
    </svg>
  );
}

function TheaterIcon() {
  return (
    <svg {...iconProps}>
      <rect x="2" y="6.5" width="20" height="11" rx="2" />
    </svg>
  );
}

function GridIcon() {
  return (
    <svg {...iconProps}>
      <rect x="3" y="4.5" width="8" height="6.5" rx="1.5" />
      <rect x="13" y="4.5" width="8" height="6.5" rx="1.5" />
      <rect x="3" y="13" width="8" height="6.5" rx="1.5" />
      <rect x="13" y="13" width="8" height="6.5" rx="1.5" />
    </svg>
  );
}

function ChatIcon() {
  return (
    <svg {...iconProps} width={16} height={16}>
      <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z" />
    </svg>
  );
}
