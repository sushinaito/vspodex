'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import {
  MV_STATE_EVENT,
  getLatestMultiViewState,
  type MultiViewSecondaryStream,
  type MultiViewStateEvent,
} from './_multi-view-signals';
import { ChatIframe, useChatParent, useChatTheme, type ChatStream, type ChatTheme } from './_chat-iframe';
import { useChatCollapsed } from './_chat-collapse';
import { ChatThemeIcon } from './_chat-controls';

export type { ChatStream };

interface Props {
  primary: ChatStream;
  /**
   * 'live' = real-time chat (scheduled/live streams).
   * 'replay' = YouTube chat replay synced to video playback (ended streams).
   * Only affects the primary stream; multi-view secondaries are always live
   * by construction (we only suggest multi-view when streams are live).
   */
  chatMode?: 'live' | 'replay';
  /** Opt in only when the page mounts a collapse controller and restore UI. */
  collapsible?: boolean;
}

const SPLIT_STORAGE_KEY = 'watch:chatSplit';

/**
 * Right-sidebar chat panel. Always renders the primary's chat. When
 * multi-view is active and one or more streams have been added as
 * stream-kind tiles, a tab strip appears so the user can switch between
 * primary and any secondary chat without dedicating a grid tile to it.
 *
 * A toolbar above the embed carries the chat controls: optional split mode
 * (stacks a second independent chat panel below the first, so two chats can
 * be watched simultaneously, e.g. primary + a guest stream), chat theme, and
 * collapse. Each panel tracks its own active tab and mounted iframes;
 * switching inside one panel doesn't affect the other.
 *
 * Iframes are mounted lazily on first selection and kept alive afterwards
 * (inactive ones get the `hidden` attribute) so flipping between visited
 * tabs is instant. When a secondary stream is removed from multi-view, its
 * iframe is unmounted to free up the chat client.
 */
export function Chat({ primary, chatMode = 'live', collapsible = false }: Props) {
  const { t } = useI18n();
  const parent = useChatParent();
  // Shared with the mobile details toggle through the hook's broadcast.
  const [chatTheme, toggleChatTheme] = useChatTheme();
  const [, setChatCollapsed] = useChatCollapsed();
  const [secondaries, setSecondaries] = useState<MultiViewSecondaryStream[]>([]);
  const [splitActivePref, setSplitActivePref] = useState(true);

  // Show the host and first guest chat by default, preserving an explicit
  // opt-out. A single stream still renders only one panel.
  useEffect(() => {
    try {
      const v = window.localStorage.getItem(SPLIT_STORAGE_KEY);
      setSplitActivePref(v !== '0');
    } catch {
      // ignore
    }
  }, []);

  // Persist split preference whenever the user flips it.
  const toggleSplit = useCallback(() => {
    setSplitActivePref((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SPLIT_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // Subscribe to multi-view state. PlayerSurface may have mounted before us,
  // so seed from the cached snapshot too.
  useEffect(() => {
    const initial = getLatestMultiViewState();
    if (initial) setSecondaries(initial.secondaryStreams);
    const handler = (e: Event) => {
      const ce = e as MultiViewStateEvent;
      setSecondaries(ce.detail.secondaryStreams);
    };
    window.addEventListener(MV_STATE_EVENT, handler);
    return () => window.removeEventListener(MV_STATE_EVENT, handler);
  }, []);

  const allStreams = useMemo<ChatStream[]>(
    () => [primary, ...secondaries.map((s) => ({ ...s }))],
    [primary, secondaries],
  );

  // Splitting only makes sense once there are at least two streams to choose
  // from — otherwise both panels would show the same chat.
  const canSplit = allStreams.length >= 2;
  const splitActive = canSplit && splitActivePref;

  // Reflect split state on `#watch-shell` so page CSS can make small
  // split-specific adjustments without changing the fixed chat rail width.
  // Declared before the early return so the hook order stays stable.
  useEffect(() => {
    const shell = document.getElementById('watch-shell');
    if (!shell) return;
    if (splitActive) shell.setAttribute('data-chat-split', 'true');
    else shell.removeAttribute('data-chat-split');
    return () => {
      shell.removeAttribute('data-chat-split');
    };
  }, [splitActive]);

  const themeLabel = chatTheme === 'dark' ? t('watch.chatThemeToLight') : t('watch.chatThemeToDark');
  // VspoDex's own controls. The row under it (YouTube's "Top chat" menu, ⋮)
  // belongs to the embedded chat document and cannot host these buttons.
  const toolbar = (
    <div className="ts-chat-bar">
      <span className="ts-chat-bar__label">{t('watch.chatLabel')}</span>
      {canSplit && (
        <button
          type="button"
          className={`ts-chat-bar__btn ts-chat-split-toggle${splitActive ? ' is-on' : ''}`}
          aria-pressed={splitActive}
          aria-label={splitActive ? t('watch.chatSplitDisable') : t('watch.chatSplitEnable')}
          title={splitActive ? t('watch.chatSplitDisable') : t('watch.chatSplitEnable')}
          onClick={toggleSplit}
        >
          <SplitIcon active={splitActive} />
        </button>
      )}
      <button
        type="button"
        className="ts-chat-bar__btn"
        aria-label={themeLabel}
        title={themeLabel}
        onClick={toggleChatTheme}
      >
        <ChatThemeIcon theme={chatTheme} />
      </button>
      {collapsible && (
        <button
          type="button"
          className="ts-chat-bar__btn"
          aria-label={t('watch.hideChatAria')}
          title={t('watch.hideChat')}
          onClick={() => setChatCollapsed(true)}
        >
          <CollapseIcon />
        </button>
      )}
    </div>
  );

  if (!parent) {
    return (
      <div className="ts-chat">
        {toolbar}
        <div className="ts-chat-fallback">{t('watch.chatLoading')}</div>
      </div>
    );
  }

  return (
    <div className={`ts-chat ts-chat--shell${splitActive ? ' ts-chat--split' : ''}`}>
      {toolbar}
      <ChatPanel
        primary={primary}
        allStreams={allStreams}
        parent={parent}
        instanceKey="top"
        chatMode={chatMode}
        chatTheme={chatTheme}
      />
      {splitActive && (
        <ChatPanel
          primary={primary}
          allStreams={allStreams}
          parent={parent}
          instanceKey="bottom"
          /* Prefer the first non-primary stream so the two panels show
             different chats by default — falls back to primary if there's
             only one stream available. */
          initialActiveId={allStreams[1]?.streamId ?? primary.streamId}
          chatMode={chatMode}
          chatTheme={chatTheme}
        />
      )}
    </div>
  );
}

interface ChatPanelProps {
  primary: ChatStream;
  allStreams: ChatStream[];
  parent: string;
  instanceKey: string;
  initialActiveId?: string;
  /**
   * Applies to the primary stream only. Secondaries from multi-view are
   * always live (we only suggest multi-view among currently-live streams),
   * so non-primary tabs ignore this and render live chat.
   */
  chatMode?: 'live' | 'replay';
  chatTheme?: ChatTheme;
  /** Reports the visible tab, e.g. so a multi-view chat tile can label itself. */
  onActiveChange?: (streamId: string) => void;
}

/** Also rendered inside multi-view chat tiles, so every chat has quick tabs. */
export function ChatPanel({ primary, allStreams, parent, instanceKey, initialActiveId, chatMode = 'live', chatTheme = 'dark', onActiveChange }: ChatPanelProps) {
  const { t } = useI18n();
  const [activeId, setActiveId] = useState<string>(initialActiveId ?? primary.streamId);
  const [mountedIds, setMountedIds] = useState<Set<string>>(
    () => new Set([initialActiveId ?? primary.streamId]),
  );

  // Reset when primary changes (soft-nav between watch pages).
  useEffect(() => {
    setActiveId(initialActiveId ?? primary.streamId);
    setMountedIds(new Set([initialActiveId ?? primary.streamId]));
    // We intentionally only re-init on primary change, not when the
    // `initialActiveId` prop changes; the user's tab choice should stick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primary.streamId]);

  // Fall back to primary if the active stream was removed; clean up unmounted ids.
  useEffect(() => {
    const allIds = new Set(allStreams.map((s) => s.streamId));
    if (!allIds.has(activeId)) setActiveId(primary.streamId);
    setMountedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (allIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [allStreams, activeId, primary.streamId]);

  useEffect(() => { onActiveChange?.(activeId); }, [activeId, onActiveChange]);

  // Mark the active stream as mounted on first selection.
  useEffect(() => {
    setMountedIds((prev) => {
      if (prev.has(activeId)) return prev;
      const next = new Set(prev);
      next.add(activeId);
      return next;
    });
  }, [activeId]);

  const showTabs = allStreams.length > 1;
  // Replay badge only applies to the primary stream. Hide it when a
  // secondary tab is active so the badge doesn't lie about what the user is
  // currently looking at.
  const showReplayBadge = chatMode === 'replay' && activeId === primary.streamId;

  return (
    <div
      className={`ts-chat-panel${showTabs ? ' ts-chat-panel--multi' : ''}${chatMode === 'replay' ? ' ts-chat-panel--replay' : ''}`}
      data-panel={instanceKey}
    >
      {showTabs && (
        <div className="ts-chat-tabs" role="tablist" aria-label={t('watch.chatSourceAria')}>
          {allStreams.map((s) => {
            const isActive = s.streamId === activeId;
            return (
              <button
                key={s.streamId}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`ts-chat-tab${isActive ? ' is-active' : ''}`}
                onClick={() => setActiveId(s.streamId)}
                title={s.channelDisplayName}
              >
                <span className="ts-chat-tab__name">{s.channelDisplayName}</span>
              </button>
            );
          })}
        </div>
      )}
      {showReplayBadge && (
        <div className="ts-chat-replay-badge" title={t('watch.chatReplayHelp')}>
          <span className="ts-chat-replay-badge__dot" aria-hidden />
          <span className="ts-chat-replay-badge__label">{t('watch.chatReplayBadge')}</span>
          <span className="ts-chat-replay-badge__help">{t('watch.chatReplayHelp')}</span>
        </div>
      )}
      <div className="ts-chat-bodies">
        {allStreams
          .filter((s) => mountedIds.has(s.streamId))
          .map((s) => {
            const isPrimaryReplay =
              chatMode === 'replay' &&
              s.streamId === primary.streamId &&
              s.platform === 'youtube';
            // YouTube does not expose an embeddable replay-chat endpoint
            // for third-party origins — `/live_chat_replay` returns the
            // "Something went wrong" error page even with `embed_domain`
            // set, and `/live_chat` reports "chat is disabled" once the
            // stream has ended. Render a graceful fallback inside the
            // same panel slot so the right-rail layout (chat-highlights
            // below, badge above) is preserved and the user is pointed
            // at YouTube where the replay chat works natively.
            if (isPrimaryReplay) {
              const watchHref = `https://www.youtube.com/watch?v=${encodeURIComponent(s.videoId)}`;
              return (
                <div
                  key={s.streamId}
                  className="ts-chat-replay-unavailable"
                  hidden={s.streamId !== activeId}
                >
                  <p className="ts-chat-replay-unavailable__title">
                    {t('watch.chatReplayUnavailableTitle')}
                  </p>
                  <p className="ts-chat-replay-unavailable__body">
                    {t('watch.chatReplayUnavailableBody')}
                  </p>
                  <a
                    href={watchHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ts-chat-replay-unavailable__cta"
                  >
                    {t('watch.chatReplayUnavailableOpen')}
                  </a>
                </div>
              );
            }
            return (
              <ChatIframe
                key={s.streamId}
                stream={s}
                parent={parent}
                hidden={s.streamId !== activeId}
                theme={chatTheme}
              />
            );
          })}
      </div>
    </div>
  );
}

function CollapseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16M8 10l2 2-2 2" />
    </svg>
  );
}

function SplitIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
      {active ? (
        <>
          <rect x="4" y="4" width="16" height="7" rx="1.5" fill="currentColor" />
          <rect x="4" y="13" width="16" height="7" rx="1.5" fill="currentColor" />
        </>
      ) : (
        <rect x="4" y="4" width="16" height="16" rx="1.5" fill="currentColor" opacity="0.85" />
      )}
    </svg>
  );
}
