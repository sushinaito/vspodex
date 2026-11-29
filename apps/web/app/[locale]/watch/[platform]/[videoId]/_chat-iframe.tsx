'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { useEmbedRemountOnGoLive } from '@/components/stream-live-state';

export type ChatTheme = 'dark' | 'light';

const CHAT_THEME_STORAGE_KEY = 'watch:chatTheme';
/** Broadcast on toggle so every chat surface (sidebar panels, multi-view chat tiles) re-themes together. */
const CHAT_THEME_EVENT = 'ts:chat-theme';

export interface ChatStream {
  /** Stable id used as React key + tab/tile identity. Matches `Stream.id`. */
  streamId: string;
  platform: 'youtube' | 'twitch';
  videoId: string;
  /** Twitch channel login. Required for Twitch chat — embed URL needs the channel name, not the broadcast id. */
  channelHandle: string | null;
  channelDisplayName: string;
}

interface Props {
  stream: ChatStream;
  /** Page hostname; YouTube needs `embed_domain`, Twitch needs `parent`. */
  parent: string;
  /** When true, applies the HTML `hidden` attribute. The iframe stays mounted so its connection is preserved. */
  hidden?: boolean;
  /**
   * Chat colour scheme. Defaults to dark to match the site theme — the
   * YouTube embed would otherwise come up light regardless of the parent
   * page. Changing it swaps the iframe `src` (a reload); fine for a manual
   * toggle.
   *
   * The iframe element also pins `color-scheme` to this value. Parent pages
   * with `html { color-scheme: dark }` otherwise leak that scheme into the
   * nested YouTube/Twitch document, so a light chat paints white text on a
   * white canvas (usernames and messages vanish; only coloured mentions remain).
   */
  theme?: ChatTheme;
}

/**
 * Renders the platform-native live chat for one stream. Used both by the
 * watch-page sidebar (`<Chat>`) and by chat-kind tiles in the multi-view grid
 * (`<PlayerSurface>`). Centralised so the iframe URL params and a11y attrs
 * don't drift between the two call sites.
 *
 * - YouTube: `https://www.youtube.com/live_chat?v=…&embed_domain=…`
 *   (the `embed_domain` must match the page's hostname; `dark_theme=1`
 *   requests the dark palette — without it the embed defaults to light)
 * - Twitch:  `https://www.twitch.tv/embed/<channel>/chat?parent=…`
 *   (Twitch requires the channel login, and `parent` must match the page
 *   host; `darkpopout` is Twitch's dark-theme switch)
 */
export function ChatIframe({ stream, parent, hidden = false, theme = 'dark' }: Props) {
  const { t } = useI18n();
  // Same waiting-room freeze as the player: YouTube's live_chat embed for a
  // scheduled video keeps "chat will start" until the iframe is rebuilt.
  const goLiveNonce = useEmbedRemountOnGoLive(stream.platform, stream.videoId, 'scheduled');
  const embedStyle = { colorScheme: theme };
  if (stream.platform === 'youtube') {
    const src =
      `https://www.youtube.com/live_chat?v=${encodeURIComponent(stream.videoId)}&embed_domain=${encodeURIComponent(parent)}` +
      (theme === 'dark' ? '&dark_theme=1' : '');
    return (
      <iframe
        key={goLiveNonce}
        src={src}
        title={t('watch.chatYoutubeTitle', { channel: stream.channelDisplayName })}
        className="ts-chat-iframe"
        data-chat-theme={theme}
        style={embedStyle}
        referrerPolicy="origin"
        hidden={hidden}
      />
    );
  }

  // Twitch
  if (!stream.channelHandle) {
    return (
      <div className="ts-chat-fallback" hidden={hidden}>
        {t('watch.chatTwitchUnavailable')}
      </div>
    );
  }
  // Twitch's chat embed needs the full set of iframe capabilities — it uses
  // postMessage, storage access, popups for OAuth login, etc. It opts in to
  // embedding by setting `Content-Security-Policy: frame-ancestors <parent>`
  // per the parent= query param, so we don't need to sandbox it ourselves.
  const src =
    `https://www.twitch.tv/embed/${encodeURIComponent(stream.channelHandle)}/chat?parent=${encodeURIComponent(parent)}` +
    (theme === 'dark' ? '&darkpopout' : '');
  return (
    <iframe
      key={goLiveNonce}
      src={src}
      title={t('watch.chatTwitchTitle', { channel: stream.channelDisplayName })}
      className="ts-chat-iframe"
      data-chat-theme={theme}
      style={embedStyle}
      allow="autoplay; clipboard-write; fullscreen"
      hidden={hidden}
    />
  );
}

/**
 * Hook that resolves `window.location.hostname` after mount. Returns `null`
 * during SSR/initial render — call sites should render a fallback in that case.
 */
export function useChatParent(): string | null {
  const [parent, setParent] = useState<string | null>(null);
  useEffect(() => {
    setParent(window.location.hostname);
  }, []);
  return parent;
}

/**
 * Shared chat colour-scheme preference: dark by default, persisted in
 * localStorage, and broadcast on change so every mounted chat surface
 * (both sidebar panels and any multi-view chat tiles) flips together.
 *
 * Hydration note: the stored value is read in an effect, like
 * {@link useChatParent}. Chat iframes only render once `parent` resolves
 * (also post-mount), and React batches the two setStates into one commit —
 * so a user with a saved 'light' preference never flashes a dark iframe.
 */
export function useChatTheme(): [ChatTheme, () => void] {
  const [theme, setTheme] = useState<ChatTheme>('dark');
  // Mirror for the toggle callback — lets it stay identity-stable while still
  // reading the current value, and keeps the setState updater side-effect-free.
  const themeRef = useRef<ChatTheme>('dark');
  themeRef.current = theme;

  useEffect(() => {
    try {
      if (window.localStorage.getItem(CHAT_THEME_STORAGE_KEY) === 'light') setTheme('light');
    } catch {
      // ignore
    }
    const onTheme = (e: Event) => {
      const next = (e as CustomEvent<ChatTheme>).detail;
      setTheme(next === 'light' ? 'light' : 'dark');
    };
    window.addEventListener(CHAT_THEME_EVENT, onTheme);
    return () => window.removeEventListener(CHAT_THEME_EVENT, onTheme);
  }, []);

  // The toggle only persists + broadcasts; this hook instance picks the new
  // value up through its own event listener, same as every other instance.
  const toggle = useCallback(() => {
    const next: ChatTheme = themeRef.current === 'dark' ? 'light' : 'dark';
    try {
      // Dark is the default — store only the deviation.
      if (next === 'light') window.localStorage.setItem(CHAT_THEME_STORAGE_KEY, 'light');
      else window.localStorage.removeItem(CHAT_THEME_STORAGE_KEY);
    } catch {
      // ignore
    }
    window.dispatchEvent(new CustomEvent<ChatTheme>(CHAT_THEME_EVENT, { detail: next }));
  }, []);

  return [theme, toggle];
}
