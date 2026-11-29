'use client';

// One persistent player and one copy of each panel across responsive layouts.
import { createContext, useContext, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { HeaderBackButton } from '@/components/header-back-button';
import { Icon } from '@/components/console/icon';
import type { Locale } from '@/lib/i18n';
import './mobile-watch.css';

type Kind = 'live' | 'scheduled' | 'archive' | 'clip';
type Panel = 'chat' | 'comments' | 'clips' | 'monitor' | 'source';
const labels = {
  'zh-Hant': {
    live: '直播中',
    scheduled: '等待開播',
    archive: '直播存檔',
    clip: '剪輯',
    chat: '聊天室',
    comments: 'YouTube 留言',
    clips: '剪輯',
    monitor: '監測',
    source: '來源',
    panels: '觀看面板',
    info: '影片資訊',
    close: '收起資訊',
    compact: '精簡播放器',
    portrait: '直式播放器',
    empty: '目前沒有可顯示的內容。',
  },
  'zh-Hans': {
    live: '直播中',
    scheduled: '等待开播',
    archive: '直播存档',
    clip: '剪辑',
    chat: '聊天室',
    comments: 'YouTube 评论',
    clips: '剪辑',
    monitor: '监测',
    source: '来源',
    panels: '观看面板',
    info: '视频信息',
    close: '收起信息',
    compact: '紧凑播放器',
    portrait: '竖屏播放器',
    empty: '目前没有可显示的内容。',
  },
  en: {
    live: 'LIVE',
    scheduled: 'Upcoming',
    archive: 'Archive',
    clip: 'Clip',
    chat: 'Chat',
    comments: 'YouTube comments',
    clips: 'Clips',
    monitor: 'Monitor',
    source: 'Source',
    panels: 'Watch panels',
    info: 'Video details',
    close: 'Close details',
    compact: 'Compact player',
    portrait: 'Portrait player',
    empty: 'Nothing to show yet.',
  },
  ja: {
    live: '配信中',
    scheduled: '配信予定',
    archive: 'アーカイブ',
    clip: '切り抜き',
    chat: 'チャット',
    comments: 'YouTube コメント',
    clips: '切り抜き',
    monitor: '統計',
    source: '元配信',
    panels: '視聴パネル',
    info: '動画情報',
    close: '情報を閉じる',
    compact: 'コンパクト表示',
    portrait: '縦型表示',
    empty: '表示できる内容はまだありません。',
  },
};
const Context = createContext<{
  open: boolean;
  toggle: () => void;
  title: string;
  locale: Locale;
  isShort: boolean;
  compact: boolean;
  toggleSize: () => void;
  liveTabs: Panel[];
  panel: Panel;
  selectPanel: (panel: Panel) => void;
} | null>(null);

export function MobileWatchLayout({
  children,
  kind,
  title,
  channelName,
  locale,
  hasChat = true,
  hasComments = true,
  hasMonitor = true,
  hasSource = true,
  hasClips = true,
  isShort = false,
  status,
}: {
  children: ReactNode;
  kind: Kind;
  title: string;
  channelName: string;
  locale: Locale;
  hasChat?: boolean;
  hasComments?: boolean;
  hasMonitor?: boolean;
  hasSource?: boolean;
  /** False where there is no clips panel (external guests' temp pages). */
  hasClips?: boolean;
  isShort?: boolean;
  status?: ReactNode;
}) {
  const [compact, setCompact] = useState(false);
  const ongoing = kind === 'live' || kind === 'scheduled';
  const tabs: Panel[] = ongoing
    ? [
        ...(hasChat ? ['chat' as const] : []),
        ...(hasMonitor ? ['monitor' as const] : []),
      ]
    : [
        ...(hasComments ? ['comments' as const] : []),
        ...(hasClips ? ['clips' as const] : []),
        ...(kind === 'clip'
          ? hasSource
            ? ['source' as const]
            : []
          : hasMonitor
            ? ['monitor' as const]
            : []),
      ];
  const first: Panel = tabs[0] ?? (ongoing ? 'monitor' : 'clips');
  // With no panel to show, the details ARE the page below the player — open
  // them rather than leaving a blank area behind a toggle.
  const [open, setOpen] = useState(tabs.length === 0);
  const [panel, setPanel] = useState<Panel>(first);
  const l = labels[locale];
  const selectPanel = (next: Panel) => {
    setPanel(next);
    setOpen(false);
  };
  return (
    <Context.Provider
      value={{
        open,
        toggle: () => setOpen((v) => !v),
        title,
        locale,
        isShort,
        compact,
        toggleSize: () => setCompact((v) => !v),
        liveTabs: ongoing ? tabs : [],
        panel,
        selectPanel,
      }}
    >
      <article
        className="ts-watch ts-watch-mobile"
        id="watch-shell"
        data-has-chat={hasChat ? 'true' : 'false'}
        data-mobile-panel={panel}
        data-mobile-info={open ? 'open' : 'closed'}
        data-watch-kind={kind}
        data-short-player={
          isShort ? (compact ? 'compact' : 'portrait') : undefined
        }
      >
        <div className="mw-heading">
          <HeaderBackButton />
          <Link href="/" prefetch={false} aria-label="VspoDex">
            ✿
          </Link>
          <span className="mw-heading__channel">{channelName}</span>
          <span className="mw-status-slot">
            {status ?? (
              <span className={`mw-status mw-status--${kind}`}>
                {kind === 'live' ? '● ' : ''}
                {l[kind]}
              </span>
            )}
          </span>
        </div>
        {children}
        {!ongoing && tabs.length > 0 && (
          <nav className="mw-tabs" aria-label={l.panels}>
            {tabs.map((tab) => (
              <button
                key={tab}
                type="button"
                aria-pressed={panel === tab}
                aria-controls={`watch-panel-${tab}`}
                onClick={() => selectPanel(tab)}
              >
                <Icon
                  name={
                    tab === 'clips'
                      ? 'scissors'
                      : tab === 'source'
                        ? 'link'
                        : tab === 'monitor'
                          ? 'sliders'
                          : 'list'
                  }
                  size={21}
                />
                <span>{l[tab]}</span>
              </button>
            ))}
          </nav>
        )}
      </article>
    </Context.Provider>
  );
}
export function MobileWatchBar() {
  const c = useContext(Context);
  if (!c) return null;
  return (
    <div className="mw-bar">
      <button
        className="mw-info-toggle"
        type="button"
        aria-expanded={c.open}
        aria-controls="watch-details"
        onClick={c.toggle}
      >
        <span>
          <strong>{c.title}</strong>
          <small>{labels[c.locale][c.open ? 'close' : 'info']}</small>
        </span>
        <Icon name={c.open ? 'chevU' : 'chevD'} size={18} />
      </button>
      {c.liveTabs.length > 0 && (
        <nav className="mw-live-tabs" aria-label={labels[c.locale].panels}>
          {c.liveTabs.map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={!c.open && c.panel === tab}
              aria-label={labels[c.locale][tab]}
              aria-controls={`watch-panel-${tab}`}
              onClick={() => c.selectPanel(tab)}
            >
              {tab === 'chat' ? (
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z" />
                  <path d="M7 9h10M7 13h6" />
                </svg>
              ) : (
                <Icon name="sliders" size={18} />
              )}
              <span>{labels[c.locale][tab]}</span>
            </button>
          ))}
        </nav>
      )}
      {c.isShort && (
        <button
          className="mw-size-toggle"
          type="button"
          onClick={c.toggleSize}
          aria-label={labels[c.locale][c.compact ? 'portrait' : 'compact']}
          title={labels[c.locale][c.compact ? 'portrait' : 'compact']}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <rect
              x={c.compact ? 7 : 3}
              y={c.compact ? 3 : 7}
              width={c.compact ? 10 : 18}
              height={c.compact ? 18 : 10}
              rx="2"
            />
          </svg>
        </button>
      )}
    </div>
  );
}
export function MobileWatchPanel({
  name,
  children,
  locale,
}: {
  name: Panel;
  children: ReactNode;
  locale: Locale;
}) {
  return (
    <div className="mw-panel" id={`watch-panel-${name}`} data-panel={name}>
      <div className="mw-panel-content">{children}</div>
      <p className="mw-empty">{labels[locale].empty}</p>
    </div>
  );
}
