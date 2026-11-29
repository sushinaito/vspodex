'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';
import { Icon } from '@/components/console/icon';
import { avatarAt } from '@/lib/img';
import { paletteFor } from '@/components/console/palette';
import { useI18n } from '@/components/i18n-provider';
import type { TranslationKey } from '@/lib/i18n';
import { formatScAmount } from '@/lib/chat/highlights-shared';
import { formatTimecode } from '@/lib/utils';
import type {
  ChatActivityEntry,
  ChatActivityLogView,
  ChatActivityMessageView,
  ChatActivitySessionView,
} from '@/lib/chat/activity-shared';

interface Props {
  /** Entries currently visible in the member rail. */
  entries: ChatActivityEntry[];
  /**
   * Stable full set used to retain the active pane while a parent filters the
   * rail. This prevents each search keystroke from auto-selecting and fetching
   * a different member; a new log is loaded only after an explicit click.
   */
  selectionEntries?: ChatActivityEntry[];
  initialLog: ChatActivityLogView | null;
  initialSlug?: string | null;
  loadLog: (entry: ChatActivityEntry) => Promise<ChatActivityLogView | null>;
  paneTitleKey?: TranslationKey;
  noRecentKey?: TranslationKey;
  /** Called when the visitor picks a member on the rail (e.g. to mirror it in the URL). */
  onSelect?: (entry: ChatActivityEntry) => void;
}

/**
 * Master-detail log shared by the public Channels view and the personalized
 * Favorites section. Only the active member's log is requested, and completed
 * logs stay in memory while the visitor switches around the rail.
 */
export function ChatActivity({
  entries,
  selectionEntries = entries,
  initialLog,
  initialSlug,
  loadLog,
  paneTitleKey = 'favorites.chatActivityPaneTitle',
  noRecentKey = 'favorites.chatActivityNoRecent',
  onSelect,
}: Props) {
  const { t } = useI18n();
  const initialEntry = useMemo(
    () => selectionEntries.find((entry) => entry.slug === initialSlug) ?? selectionEntries[0],
    [initialSlug, selectionEntries],
  );
  const [activeId, setActiveId] = useState(initialEntry?.channelId ?? '');
  const [logs, setLogs] = useState<Record<string, ChatActivityLogView>>(() =>
    initialLog ? { [initialLog.channelId]: initialLog } : {},
  );
  const [failed, setFailed] = useState<Record<string, true>>({});
  const [loading, setLoading] = useState<Record<string, true>>({});
  const logsRef = useRef(logs);
  const failedRef = useRef(failed);
  const inFlightRef = useRef(new Set<string>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeEntry = useMemo(
    () => selectionEntries.find((entry) => entry.channelId === activeId) ?? initialEntry,
    [activeId, initialEntry, selectionEntries],
  );

  const requestLog = useCallback(async (entry: ChatActivityEntry) => {
    const channelId = entry.channelId;
    if (
      logsRef.current[channelId]
      || failedRef.current[channelId]
      || inFlightRef.current.has(channelId)
    ) {
      return;
    }

    inFlightRef.current.add(channelId);
    if (mountedRef.current) {
      setLoading((current) => ({ ...current, [channelId]: true }));
    }
    try {
      const log = await loadLog(entry);
      if (!mountedRef.current) return;
      if (log) {
        logsRef.current = { ...logsRef.current, [channelId]: log };
        setLogs(logsRef.current);
      } else {
        failedRef.current = { ...failedRef.current, [channelId]: true };
        setFailed(failedRef.current);
      }
    } catch {
      if (!mountedRef.current) return;
      failedRef.current = { ...failedRef.current, [channelId]: true };
      setFailed(failedRef.current);
    } finally {
      inFlightRef.current.delete(channelId);
      if (mountedRef.current) {
        setLoading((current) => {
          const next = { ...current };
          delete next[channelId];
          return next;
        });
      }
    }
  }, [loadLog]);

  const initialChannelId = initialEntry?.channelId;
  useEffect(() => {
    if (initialChannelId) {
      const entry = selectionEntries.find(
        (candidate) => candidate.channelId === initialChannelId,
      );
      if (entry) void requestLog(entry);
    }
  }, [initialChannelId, requestLog, selectionEntries]);

  const resolvedActiveId = activeEntry?.channelId ?? '';
  const activeLog = logs[resolvedActiveId];
  const activeAccent = paletteFor(resolvedActiveId);
  const isLoading = Boolean(loading[resolvedActiveId]);
  const isWaiting = !activeLog && !failed[resolvedActiveId];

  return (
    <div className="ts-fol-chat">
      <div className="ts-fol-chat__rail">
        {entries.map((entry) => {
          const accent = paletteFor(entry.channelId);
          const avatar = avatarAt(entry.avatarUrl, 56);
          const isActive = entry.channelId === resolvedActiveId;
          return (
            <button
              key={entry.channelId}
              type="button"
              onClick={() => {
                setActiveId(entry.channelId);
                void requestLog(entry);
                onSelect?.(entry);
              }}
              aria-pressed={isActive}
              // The narrow-viewport rail hides the label, which would strip
              // this button's accessible name along with it.
              aria-label={entry.displayName}
              className={`ts-fol-chat__oshi${isActive ? ' is-active' : ''}`}
              style={{ ['--row-accent' as string]: accent.cssVar }}
            >
              {avatar ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={avatar}
                  alt=""
                  className="ts-fol-chat__oshi-avatar"
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="ts-fol-chat__oshi-avatar-fallback" aria-hidden>
                  {entry.displayName.slice(0, 1)}
                </span>
              )}
              <span className="ts-fol-chat__oshi-info">
                <span className="ts-fol-chat__oshi-name">{entry.displayName}</span>
                <span className="ts-fol-chat__oshi-meta">
                  {t(chatActivityCountKey(entry.messageCount, entry.streamCount), {
                    count: entry.messageCount,
                    streamCount: entry.streamCount,
                  })}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <div
        className="ts-fol-chat__pane"
        style={{ ['--row-accent' as string]: activeAccent.cssVar }}
      >
        <header className="ts-fol-chat__pane-head">
          <span className="ts-fol-chat__pane-title">
            {t(paneTitleKey, {
              name: activeEntry?.displayName ?? '',
            })}
          </span>
          {activeLog?.truncated && (
            <span className="ts-fol-chat__pane-note">
              {t('favorites.chatActivityTruncated', {
                count: countMessages(activeLog),
              })}
            </span>
          )}
        </header>

        <div
          className="ts-fol-chat__log"
          aria-live="polite"
          aria-busy={isLoading || isWaiting}
        >
          {isLoading || isWaiting ? (
            <p className="ts-fol-chat__state">{t('favorites.chatActivityLoading')}</p>
          ) : activeLog?.sessions.length ? (
            activeLog.sessions.map((session) => (
              <Session key={session.streamId} session={session} />
            ))
          ) : activeLog ? (
            <p className="ts-fol-chat__state">{t(noRecentKey)}</p>
          ) : (
            <p className="ts-fol-chat__state">{t('favorites.chatActivityFailed')}</p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One stream visit. The header toggles the message list — on phones the
 * visit title used to be a watch link, so tapping a stacked sticky header
 * navigated away (or hit an overlapping header) instead of revealing the
 * chat. Watch stays a sibling control.
 */
function Session({ session }: { session: ChatActivitySessionView }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const hostAvatar = avatarAt(session.host.avatarUrl, 32);
  const watchHref = `/watch/${session.platform}/${session.platformVideoId}`;

  return (
    <section className={`ts-fol-chat__sess${expanded ? '' : ' is-collapsed'}`}>
      <header className="ts-fol-chat__sess-head">
        <button
          type="button"
          className="ts-fol-chat__sess-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {hostAvatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={hostAvatar}
              alt=""
              className="ts-fol-chat__sess-avatar"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          ) : (
            <span className="ts-fol-chat__sess-avatar-fallback" aria-hidden>
              {session.host.displayName.slice(0, 1)}
            </span>
          )}
          <span className="ts-fol-chat__sess-copy">
            <span className="ts-fol-chat__sess-title">{session.title}</span>
            <span className="ts-fol-chat__sess-host">{session.host.displayName}</span>
          </span>
          <Icon
            name={expanded ? 'chevU' : 'chevD'}
            size={12}
            className="ts-fol-chat__sess-chev"
          />
        </button>
        <Link
          href={watchHref}
          prefetch={false}
          className="ts-fol-chat__sess-watch"
          aria-label={t('favorites.chatActivityWatchAria', { title: session.title })}
        >
          <Icon name="link" size={13} />
        </Link>
        <span className="ts-fol-chat__sess-when">
          <LocalTime date={session.latestAt} mode="auto" />
        </span>
      </header>
      {expanded && (
        <ol className="ts-fol-chat__lines">
          {session.messages.map((message) => (
            <Line key={message.id} message={message} />
          ))}
        </ol>
      )}
    </section>
  );
}

function Line({ message }: { message: ChatActivityMessageView }) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const hasSc = message.amountMicros != null && message.currency;
  const tag = notableTag(message.eventType, t);
  const expandable = Boolean(message.message);

  const onToggle = () => setExpanded((open) => !open);
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onToggle();
  };

  return (
    <li
      className={`ts-fol-chat__line${expandable ? ' ts-fol-chat__line--clickable' : ''}${
        expanded ? ' is-expanded' : ''
      }`}
      onClick={expandable ? onToggle : undefined}
      onKeyDown={expandable ? onKeyDown : undefined}
      role={expandable ? 'button' : undefined}
      tabIndex={expandable ? 0 : undefined}
      aria-expanded={expandable ? expanded : undefined}
    >
      <span className="ts-fol-chat__at">
        {message.tsOffsetSeconds != null ? (
          <span
            aria-label={t('favorites.chatActivityAtAria', {
              time: formatTimecode(message.tsOffsetSeconds),
            })}
          >
            {formatTimecode(message.tsOffsetSeconds)}
          </span>
        ) : (
          <LocalTime date={message.tsEmitted} mode="time" />
        )}
      </span>
      {message.message ? (
        <span className="ts-fol-chat__msg">{formatChatMessage(message.message)}</span>
      ) : (
        <span className="ts-fol-chat__msg ts-fol-chat__msg--muted">
          {tag ?? t('favorites.chatActivityNoMessage')}
        </span>
      )}
      {hasSc && (
        <span className="ts-fol-chat__sc">
          {formatScAmount(message.amountMicros!, message.currency!, locale)}
        </span>
      )}
      {message.message && tag && <span className="ts-fol-chat__tag">{tag}</span>}
    </li>
  );
}

/**
 * Nearly every cross-channel row is a moderator message because VSpo members
 * moderate for one another. Mark only the events whose type adds information.
 */
function notableTag(
  eventType: ChatActivityMessageView['eventType'],
  t: (key: TranslationKey) => string,
): string | null {
  switch (eventType) {
    case 'superchat':
      return t('chatHighlights.tagSuperchat');
    case 'super_sticker':
      return t('chatHighlights.tagSuperSticker');
    case 'pinned':
      return t('chatHighlights.tagPinned');
    case 'owner_message':
      return t('chatHighlights.tagOwner');
    case 'moderator_message':
    case 'roster_member_chat':
      return null;
  }
}

function countMessages(log: ChatActivityLogView): number {
  return log.sessions.reduce((count, session) => count + session.messages.length, 0);
}

function chatActivityCountKey(
  messageCount: number,
  streamCount: number,
): TranslationKey {
  if (messageCount === 1 && streamCount === 1) {
    return 'favorites.chatActivityCountBothOne';
  }
  if (messageCount === 1) return 'favorites.chatActivityCountMessageOne';
  if (streamCount === 1) return 'favorites.chatActivityCountOne';
  return 'favorites.chatActivityCount';
}

const YOUTUBE_SHORTCODE_EMOJI: Record<string, string> = {
  'face-red-droopy-eyes': '🥺',
  'face-blue-smiling': '😊',
  'face-pink-tears': '🥹',
  'face-purple-crying': '😭',
  'face-orange-frowning': '😦',
  'face-green-smiling': '😄',
  'face-red-heart-shape': '🥰',
  'face-orange-biting-nails': '😬',
  'face-turquoise-covering-eyes': '🫣',
  'face-yellow-smiling': '🙂',
  'face-fuchsia-wide-eyes': '😳',
  'face-blue-wide-eyes': '😮',
  'eyes-purple-crying': '😢',
  'hand-pink-waving': '👋',
  'hand-purple-blue-peace': '✌️',
  'hand-orange-covering-eyes': '🫣',
  'hand-yellow-heart': '🫶',
  'hand-light-blue-thumbs-up': '👍',
  'heart-red': '❤️',
  'cat-orange-whistling': '🐱',
  fire: '🔥',
  clap: '👏',
  sparkles: '✨',
  oops: '😳',
  elbowcough: '🤧',
};

const CHAT_TOKEN_RE = /(https?:\/\/\S+)|:([a-z_][a-z0-9_-]{1,47}):/g;

/**
 * Render raw YouTube `:emoji-slug:` shortcodes as Unicode emoji (for known
 * built-in YouTube emojis) or subtle readable pills (for custom channel
 * emotes), leaving URLs and numeric timestamps untouched.
 */
function formatChatMessage(text: string): ReactNode {
  if (!text.includes(':')) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  let matched = false;
  for (const match of text.matchAll(CHAT_TOKEN_RE)) {
    const start = match.index ?? 0;
    const url = match[1];
    const slug = match[2];
    if (url || !slug) continue;
    // Skip colons glued immediately to ASCII word chars on the left (e.g. foo:bar:)
    const prev = start > 0 ? text[start - 1] : '';
    if (prev && /[A-Za-z0-9_/]/.test(prev)) continue;
    matched = true;
    if (start > last) parts.push(text.slice(last, start));
    const mapped = YOUTUBE_SHORTCODE_EMOJI[slug];
    const label = slug.replace(/^[_-]+|[_-]+$/g, '').replace(/[_-]+/g, ' ') || slug;
    if (mapped) {
      parts.push(
        <span
          key={start}
          className="ts-fol-chat__emote ts-fol-chat__emote--emoji"
          role="img"
          aria-label={label}
          title={label}
        >
          {mapped}
        </span>,
      );
    } else {
      parts.push(
        <span key={start} className="ts-fol-chat__emote" title={match[0]}>
          {label}
        </span>,
      );
    }
    last = start + match[0].length;
  }
  if (!matched) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
