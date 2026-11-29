import type { ReactNode } from 'react';

/**
 * Fresh global regex per call so `lastIndex` cannot leak between
 * `matchAll` / `replace` users of the same module-level `/g` object.
 */
export function httpUrlRe(): RegExp {
  return /(https?:\/\/[^\s<>"'，、。]+)/g;
}

/**
 * Turn http(s) URLs in `text` into new-tab anchors. Returns the original
 * string when nothing matched so callers that snapshot plain text stay
 * unchanged.
 */
export function linkifyHttpUrls(text: string, className: string): ReactNode {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(httpUrlRe())) {
    const url = match[0];
    const start = match.index ?? 0;
    if (start > lastIndex) parts.push(text.slice(lastIndex, start));
    parts.push(
      <a
        key={`${start}-${url}`}
        href={url}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className={className}
      >
        {url}
      </a>,
    );
    lastIndex = start + url.length;
  }
  if (parts.length === 0) return text;
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}
