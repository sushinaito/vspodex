import { Fragment } from 'react';
import { linkifyHttpUrls } from '@/lib/http-urls';
import type { ChatMessagePart } from './message-runs';

/**
 * Renders a chat/SC body with membership stamps as images. Falls back to the
 * stringified `message` when no custom-emoji runs were projected. Plain
 * http(s) URLs become new-tab anchors so merch/store links in owner and
 * Super Chat text can be opened without copying.
 */
export function ChatMessageBody({
  message,
  parts,
  stickerUrl,
}: {
  message: string | null;
  parts?: ChatMessagePart[] | null;
  stickerUrl?: string | null;
}) {
  const hasParts = !!parts && parts.length > 0;
  if (!hasParts && !stickerUrl && !message) return null;

  return (
    <>
      {stickerUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- chat CDN; skip Vercel image optimizer
        <img
          className="ts-chat-hl__stamp ts-chat-hl__stamp--sticker"
          src={stickerUrl}
          alt=""
          title={message ?? undefined}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
        />
      ) : null}
      {parts && parts.length > 0
        ? parts.map((part, i) => renderPart(part, i))
        : message
          ? linkifyHttpUrls(message, 'ts-chat-hl__msg-link')
          : null}
    </>
  );
}

function renderPart(part: ChatMessagePart, index: number) {
  switch (part.k) {
    case 't':
      return (
        <Fragment key={`t-${index}`}>
          {linkifyHttpUrls(part.text, 'ts-chat-hl__msg-link')}
        </Fragment>
      );
    case 'e':
      return (
        // eslint-disable-next-line @next/next/no-img-element -- chat CDN; skip Vercel image optimizer
        <img
          key={`e-${index}`}
          className="ts-chat-hl__stamp"
          src={part.url}
          alt={part.alt}
          title={part.alt.startsWith(':') ? part.alt : `:${part.alt}:`}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
        />
      );
    default: {
      const _exhaustive: never = part;
      return _exhaustive;
    }
  }
}

export function chatEventHasBody(event: {
  message: string | null;
  messageParts?: ChatMessagePart[] | null;
  stickerUrl?: string | null;
}): boolean {
  return Boolean(
    event.message
    || event.stickerUrl
    || (event.messageParts && event.messageParts.length > 0),
  );
}
