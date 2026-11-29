'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { translate, type Locale } from '@/lib/i18n';
import type { CommentOrder, CommentsPage, YouTubeComment } from '@/lib/youtube/comments-types';
import { SEEK_EVENT, type SeekEventDetail } from './_description';
import styles from './comments.module.css';

// H:MM:SS or M:SS/MM:SS; a decimal tail (`1:23.456`) is not a timecode.
const timecodeRe = /(^|[^A-Za-z0-9_/:])(\d{1,2}:\d{2}:\d{2}|\d{1,2}:\d{2})(?![A-Za-z0-9_/:]|\.\d)/g;
// Keep timestamps in URL and fragment references as text. The comments panel
// seeks this video, so a time in a link to another resource must not become a
// control for this player.
const referenceRe = /(?:[a-z][a-z\d+.-]*:\/\/|\/\/|www\.|#|\?)[^\s<>"，、。]+/gi;
const closingQuote: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’' };

// Outside quotes, whitespace and the CJK punctuation referenceRe stops at end a token.
const tokenEndRe = /[\s，、。]/;
const wordCharRe = /[\p{L}\p{N}]/u;
// Decode either neighbor of a quote without changing the scanner's UTF-16 offsets.
function characterAt(text: string, at: number) {
  const unit = text.charCodeAt(at);
  if (unit >= 0xdc00 && unit <= 0xdfff && at > 0) {
    const previous = text.charCodeAt(at - 1);
    if (previous >= 0xd800 && previous <= 0xdbff) at--;
  }
  const point = text.codePointAt(at);
  return point === undefined ? '' : String.fromCodePoint(point);
}
// `don't`, `O’Brien`: an apostrophe between word characters.
const inWord = (text: string, at: number) =>
  wordCharRe.test(characterAt(text, at - 1)) && wordCharRe.test(characterAt(text, at + 1));
// Only an apostrophe between two letters (`it's`) is certainly not a quote.
const letterRe = /\p{L}/u;
const contraction = (text: string, at: number) =>
  letterRe.test(characterAt(text, at - 1)) && letterRe.test(characterAt(text, at + 1));

/**
 * Resolve independent single-quoted phrases before pending assignment quotes.
 * Committed values/other quote styles own their contents. Remaining straight
 * delimiters pair from the right, so a whitespace-ended value followed by a
 * separate `' x '` phrase keeps its own unmatched closer. A pending assignment
 * opener consumes its own closer rather than lending it to an earlier phrase.
 * Punctuation-flanked quotes stay unresolved until this pairing step; looking
 * ahead and skipping at them would mistake a value's closer for a prose opener.
 * Competing mixed-style owners keep the existing committed segment. This can
 * leave prose timestamps plain; later assignment syntax cannot reopen it.
 */
function proseQuoteOpeners(text: string) {
  const openers = new Set<number>();
  const delimiters: { at: number; opens: boolean; closes: boolean; value: boolean }[] = [];
  const resolveLine = () => {
    let close = -1;
    for (let j = delimiters.length - 1; j >= 0; j--) {
      const delimiter = delimiters[j]!;
      if (close !== -1 && (delimiter.opens || delimiter.value)) {
        const previous = delimiters[j - 1];
        // A single-word assignment apostrophe before an enclosing closer is
        // word content. Earlier words in the phrase do not change that owner.
        // A prefixed value spanning further tokens still owns its own closer.
        if (delimiter.value && previous?.opens &&
          /^[^\s，、。]+[^\S\r\n]*$/.test(text.slice(delimiter.at + 1, close))) continue;
        if (!delimiter.value) openers.add(delimiter.at);
        close = -1;
      } else if (delimiter.closes) close = delimiter.at;
    }
    delimiters.length = 0;
  };
  let assigned = false;
  let apostrophe = false;
  let lineEnd = -1;
  const nextClosers = new Map<string, number>();
  const closingAt = (at: number, close: string) => {
    if (lineEnd < at) {
      lineEnd = text.indexOf('\n', at);
      if (lineEnd === -1) lineEnd = text.length;
    }
    let next = nextClosers.get(close) ?? -1;
    if (next <= at) {
      next = text.indexOf(close, at + 1);
      while (next !== -1 && (close === "'" || close === '’') && inWord(text, next)) {
        next = text.indexOf(close, next + 1);
      }
      if (next === -1) next = text.length;
      nextClosers.set(close, next);
    }
    return next < lineEnd ? next : -1;
  };
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (char === '\n') resolveLine();
    if (tokenEndRe.test(char)) { assigned = false; apostrophe = false; continue; }
    if (char === '=') { assigned = true; apostrophe = false; continue; }
    const close = closingQuote[char];
    if (!close) continue;
    const value = assigned && !apostrophe;
    if (char === "'" && (!value || contraction(text, at))) {
      if (value || !contraction(text, at)) delimiters.push({
        at, value, opens: !wordCharRe.test(characterAt(text, at - 1)),
        closes: !wordCharRe.test(characterAt(text, at + 1)),
      });
      apostrophe = true;
      continue;
    }
    if (value || !wordCharRe.test(characterAt(text, at - 1))) {
      // A quote inside this committed segment cannot be borrowed elsewhere.
      const end = closingAt(at, close);
      if (end !== -1) at = end;
    }
  }
  resolveLine();
  return openers;
}

/**
 * A query-like token owns everything in it, even where the reference span above
 * stops at a quote. After resolving prose quote ownership, a forward pass
 * splits the text into tokens; a quoted
 * segment runs to its closing quote or the line end, so `t="1:23 2:34" 4:56`
 * keeps only 4:56 and an `=` inside a finished value never restarts parsing.
 * - A quote opens a segment at the token start, after a non-word character, or
 *   anywhere once the token has an `=` (`t=prefix'1:23 2:34'`), except a `'`
 *   between two letters there (`don't`, `prefix'abc`), which is left pending:
 *   a later non-contraction quote closes it, including after punctuation or
 *   whitespace. A separate balanced quotation, including one after `note:`,
 *   takes precedence where ownership is unambiguous; its quotes cannot close
 *   the pending value. A later assignment
 *   also starts its own quote context. Thus `t=prefix'abc 1:23.' 4:56` keeps
 *   only 4:56 while `q=don't 4:56 then '(intro)' 5:55` keeps both.
 *   A closer followed by a word protects to line end (malformed value), except
 *   the accepted prose-shaped `t=prefix'abc 1:23 def'x 4:56`: both apostrophes
 *   sit between letters, so its timestamps stay clickable like contractions.
 * - An in-word `'` or `’` never closes a single-quoted segment, so
 *   `'q=don't' 4:56` ends at its real closing quote.
 * - An enclosing quote opened before any `=` still has its contents checked, so
 *   `"t=3:45"` is protected while `"great at 1:23"` is not.
 * A token with an `=` is protected from just after the last `:` before that
 * `=`, so `0:00=OP` keeps its timestamp while `https://x?t=3:45` does not.
 */
export function queryTokenSpans(text: string) {
  const spans: { start: number; end: number }[] = [];
  const independentQuotes = proseQuoteOpeners(text);
  let pending = -1;
  let lineEnd = -1;
  const endOfLine = (at: number) => {
    if (lineEnd < at) {
      lineEnd = text.indexOf('\n', at);
      if (lineEnd === -1) lineEnd = text.length;
    }
    return lineEnd;
  };
  let i = 0;
  while (i < text.length) {
    if (tokenEndRe.test(text[i]!)) {
      if (text[i] === '\n') pending = -1;
      i++;
      continue;
    }
    const start = i;
    let equals = -1;
    let colon = -1;
    let parameterBoundary = false;
    const note = (at: number) => {
      if (text[at] === '=') {
        // Only outside committed quoted segments: an independent assignment
        // must not donate its opener to an older pending contraction.
        if (equals === -1 || parameterBoundary) pending = -1;
        if (equals === -1) equals = at;
        parameterBoundary = false;
      } else if (text[at] === '&' || text[at] === ';') parameterBoundary = true;
      else if (equals === -1 && text[at] === ':') colon = at;
    };
    const opens = (at: number) => at === start || !wordCharRe.test(characterAt(text, at - 1)) ||
      (equals !== -1 && !(text[at] === "'" && contraction(text, at)));
    while (i < text.length && !tokenEndRe.test(text[i]!)) {
      if (pending !== -1 && text[i] === "'" && !contraction(text, i)) {
        if (!independentQuotes.has(i)) {
          spans.push({ start: pending, end: wordCharRe.test(characterAt(text, i + 1)) ? endOfLine(i) : i + 1 });
          pending = -1;
          i++;
          continue;
        }
      }
      const close = closingQuote[text[i]!];
      if (close && opens(i)) {
        const enclosing = equals === -1;
        const apostrophes = close === "'" || close === '’';
        for (i++; i < text.length && text[i] !== '\n'; i++) {
          if (text[i] === close && !(apostrophes && inWord(text, i))) break;
          if (enclosing) note(i);
        }
        if (text[i] === close) {
          // A malformed assigned single-quote closer protects its whole line,
          // including when punctuation or whitespace comes before the closer.
          i = !enclosing && apostrophes && wordCharRe.test(characterAt(text, i + 1))
            ? endOfLine(i)
            : i + 1;
        }
        continue;
      }
      // Not an opener, so after an `=` this is a `'` between letters (`don't`, `prefix'abc`).
      if (equals !== -1 && pending === -1 && text[i] === "'") pending = Math.max(start, colon + 1);
      note(i);
      i++;
    }
    if (equals !== -1) spans.push({ start: Math.max(start, colon + 1), end: i });
  }
  return spans;
}
// Part of a larger decimal/colon number (`0.1:23`, the `4:56` of `1:23.4:56`).
const decimalBeforeRe = /\d\.$/;
// A time-of-day suffix on the same line, however it is spaced.
const meridiemRe = /^[^\S\r\n]*[AaPp]\.?[^\S\r\n]?[Mm]\.?(?![A-Za-z])/;
// What text cut off at the limit could still have continued into: `5:09:07`
// from a terminal `5:09`, `1:23.456` from `1:23.`, `12:30 PM` from `12:30 P`.
const incompleteSuffixRe = /^(?:\.|[^\S\r\n]*(?:[AaPp]\.?[^\S\r\n]?)?)$/;

function keyboardFocus(target: HTMLElement) {
  try { return target.matches(':focus-visible'); } catch { return true; }
}

function commentTextWithTimecodes(text: string, truncated: boolean, locale: Locale, onKeyboardFocus?: () => void): ReactNode {
  const references = [...text.matchAll(referenceRe)]
    .map(match => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }))
    .concat(queryTokenSpans(text));
  const parts: ReactNode[] = [];
  let last = 0;
  let lastTimecodeEnd = -1;
  for (const match of text.matchAll(timecodeRe)) {
    const label = match[2];
    if (!label) continue;
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    const end = start + label.length;
    if (references.some(reference => start >= reference.start && start < reference.end)) continue;
    // A hyphen joins a range only straight after a timestamp (`1:23-2:34`);
    // otherwise it, like `+`, signs the value (`-1:23`, `12:30:00+09:00`).
    const sign = text[start - 1];
    if (sign === '+' || ((sign === '-' || sign === '−') && lastTimecodeEnd !== start - 1)) continue;
    if (decimalBeforeRe.test(text.slice(Math.max(0, start - 2), start)) || meridiemRe.test(text.slice(end))) continue;
    // The server can cut text at its limit, so an ending that could still
    // continue into something else stays plain.
    if (truncated && incompleteSuffixRe.test(text.slice(end))) continue;
    const fields = label.split(':').map(Number);
    const minutes = fields[fields.length - 2]!;
    const seconds = fields[fields.length - 1]!;
    if (minutes >= 60 || seconds >= 60) continue;
    const offset = (fields.length === 3 ? fields[0]! * 3600 : 0) + minutes * 60 + seconds;
    lastTimecodeEnd = end;
    parts.push(text.slice(last, start));
    parts.push(<button key={start} className={styles.timecode} type="button"
      aria-label={translate(locale, 'watch.chapterSeekAria', { time: label })}
      // Keyboard focus inside a collapsed comment expands it instead of
      // scrolling the clamped text behind a "Read more" that still says closed.
      onFocus={event => { if (onKeyboardFocus && keyboardFocus(event.currentTarget)) onKeyboardFocus(); }}
      onKeyDown={event => { if (event.key === ' ') event.stopPropagation(); }}
      onClick={() => window.dispatchEvent(new CustomEvent<SeekEventDetail>(SEEK_EVENT, { detail: { seconds: offset } }))}>
      {label}
    </button>);
    last = end;
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(last));
  return parts;
}

function Icon({ name }: { name: 'youtube' | 'chevron' | 'external' | 'like' | 'comment' }) {
  const paths = {
    youtube: 'm10 8 6 4-6 4V8Z', chevron: 'm6 9 6 6 6-6',
    external: 'M14 4h6v6m0-6L10 14M10 4H4v16h16v-6',
    like: 'M7 10v10H3V10h4Zm0 0 5-7 2 1v6h5a2 2 0 0 1 2 2l-2 8H7',
    comment: 'M21 11a8 8 0 0 1-8 8H6l-4 3 1-7a8 8 0 0 1-1-4 8 8 0 0 1 8-8h3a8 8 0 0 1 8 8Z',
  };
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === 'youtube' && <rect x="2" y="5" width="20" height="14" rx="4" fill="currentColor" stroke="none" />}
    <path d={paths[name]} {...(name === 'youtube' ? { fill: 'var(--ts-bg)', stroke: 'none' } : {})} />
  </svg>;
}

function useCommentPages(videoId: string) {
  const [page, setPage] = useState<CommentsPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<CommentsPage['state'] | null>(null);
  const [retryAt, setRetryAt] = useState(0);
  const [cooling, setCooling] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => setCooling(false), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);
  async function load(order: CommentOrder, cursor?: string, replace = false) {
    if (cooling) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    if (replace) setPage(null);
    try {
      const params = new URLSearchParams({ order, ...(cursor ? { cursor } : {}) });
      const response = await fetch(`/api/youtube/comments/${videoId}?${params}`, { signal: controller.signal });
      const result = await response.json() as CommentsPage;
      if (controller.signal.aborted) return;
      if (!response.ok || !['ok', 'disabled'].includes(result.state)) {
        setError(result.state === 'limited' ? 'limited' : 'unavailable');
        if (response.status === 429 || response.status === 503) {
          const seconds = Number(response.headers.get('Retry-After')) || 60;
          setCooling(true);
          setRetryAt(Date.now() + Math.min(3600, Math.max(1, seconds)) * 1000);
        }
        return;
      }
      setPage(previous => {
        const comments = replace ? [] : previous?.comments ?? [];
        const ids = new Set(comments.map(c => c.id));
        return { ...result, comments: [...comments, ...result.comments.filter(c => !ids.has(c.id))] };
      });
    } catch {
      if (!controller.signal.aborted) setError('unavailable');
    } finally {
      if (request.current === controller && !controller.signal.aborted) setLoading(false);
    }
  }
  return { page, loading, error, cooling, load };
}

function Comment({ comment, videoId, order, locale }: {
  comment: YouTubeComment; videoId: string; order: CommentOrder; locale: Locale;
}) {
  const [expanded, setExpanded] = useState(false);
  const textId = useId();
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const link = `https://www.youtube.com/watch?v=${videoId}&lc=${encodeURIComponent(comment.id)}`;
  const long = comment.text.length > 280 || comment.text.split('\n').length > 4;
  return <li className={styles.comment}>
    {comment.avatar ? /* eslint-disable-next-line @next/next/no-img-element */
      <img className={styles.avatar} src={comment.avatar} alt="" width={36} height={36} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
      : <span className={styles.avatar} aria-hidden="true">{[...comment.author.replace(/^@/, '')][0]?.toUpperCase() ?? '?'}</span>}
    <div className={styles.body}>
      <div className={styles.byline}>
        <strong>{comment.author}</strong>
        <a href={link} target="_blank" rel="noopener noreferrer">
          <time dateTime={comment.publishedAt}>{new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(comment.publishedAt))}</time>
        </a>
        {comment.edited && <span>{t('comments.edited')}</span>}
      </div>
      <p id={textId} className={`${styles.text} ${long && !expanded ? styles.clamped : ''}`}>{commentTextWithTimecodes(comment.text, comment.truncated, locale, long && !expanded ? () => setExpanded(true) : undefined)}{comment.truncated ? '…' : ''}</p>
      {long && <button className={styles.textToggle} type="button" aria-expanded={expanded} aria-controls={textId} onClick={() => setExpanded(!expanded)}>{t(expanded ? 'comments.readLess' : 'comments.readMore')}</button>}
      {comment.truncated && (!long || expanded) && <a className={styles.fullComment} href={link} target="_blank" rel="noopener noreferrer">{t('comments.readFull')} <Icon name="external" /></a>}
      <div className={styles.actions}>
        <span className={styles.likes} aria-label={t('comments.likes').replace('{count}', comment.likes.toLocaleString(locale))}><Icon name="like" />{comment.likes.toLocaleString(locale)}</span>
      </div>
      {comment.repliesCursor && <Replies videoId={videoId} order={order} locale={locale} cursor={comment.repliesCursor} count={comment.replyCount} />}
    </div>
  </li>;
}

function Replies({ videoId, order, locale, cursor, count }: {
  videoId: string; order: CommentOrder; locale: Locale; cursor: string; count: number;
}) {
  const [open, setOpen] = useState(false);
  const feed = useCommentPages(videoId);
  const id = useId();
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  return <div className={styles.replies}>
    <button className={styles.replyToggle} type="button" aria-expanded={open} aria-controls={id} onClick={() => {
      setOpen(!open);
      if (!open && !feed.page && !feed.loading) void feed.load(order, cursor);
    }}><Icon name="chevron" />{open ? t('comments.hideReplies') : t('comments.replies').replace('{count}', count.toLocaleString(locale))}</button>
    {open && <div id={id} className={styles.replyThread}>
      <ul className={styles.list}>{feed.page?.comments.map(c => <Comment key={c.id} comment={c} videoId={videoId} order={order} locale={locale} />)}</ul>
      <FeedStatus feed={feed} locale={locale} onLoad={() => void feed.load(order, feed.page?.nextCursor ?? cursor)} />
    </div>}
  </div>;
}

function FeedStatus({ feed, locale, onLoad }: { feed: ReturnType<typeof useCommentPages>; locale: Locale; onLoad: () => void }) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const message = feed.loading ? t('comments.loading') : feed.error === 'limited' ? t('comments.limited')
    : feed.error ? t('comments.unavailable') : feed.page?.state === 'disabled' ? t('comments.disabled')
      : feed.page?.state === 'ok' && feed.page.comments.length === 0 ? t('comments.empty') : null;
  return <>
    {feed.loading && !feed.page && <div className={styles.skeletons} aria-hidden="true">{[0, 1, 2].map(i => <div className={styles.skeleton} key={i}><i /><span><b /><b /><b /></span></div>)}</div>}
    <div role="status" aria-live="polite" className={`${styles.status} ${message ? styles.hasStatus : ''}`}>{message}</div>
    {!feed.loading && (feed.error || feed.page?.nextCursor) &&
      <button className={styles.more} type="button" disabled={feed.cooling} onClick={onLoad}>{t(feed.error ? 'comments.retry' : 'comments.more')}<Icon name="chevron" /></button>}
  </>;
}

export function YouTubeComments({ videoId, locale }: { videoId: string; locale: Locale }) {
  const [open, setOpen] = useState(false);
  const [order, setOrder] = useState<CommentOrder>('relevance');
  const feed = useCommentPages(videoId);
  const id = useId();
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  function toggle() {
    setOpen(!open);
    if (!open && !feed.page && !feed.loading) void feed.load(order);
  }
  return <section className={styles.panel} data-comments-state={open ? 'open' : 'collapsed'} aria-label={t('comments.title')}>
    <div className={styles.header}>
      <div className={styles.title}><span className={styles.youtube}><Icon name="youtube" /></span><h2>{t('comments.title')}</h2></div>
      <div className={styles.headerActions}>
        <a className={styles.youtubeLink} href={`https://www.youtube.com/watch?v=${videoId}`} target="_blank" rel="noopener noreferrer">{t('comments.onYoutube')}<Icon name="external" /></a>
        {open && <button className={styles.collapse} type="button" aria-label={t('comments.hide')} aria-expanded={open} aria-controls={id} onClick={toggle}><Icon name="chevron" /></button>}
      </div>
    </div>
    {!open && <button className={styles.reveal} type="button" aria-label={t('comments.show')} aria-expanded={false} aria-controls={id} onClick={toggle}>
      <span className={styles.revealIcon}><Icon name="comment" /></span>
      <span className={styles.revealCopy}><strong>{t('comments.show')}</strong><span>{t('comments.preview')}</span></span>
      <Icon name="chevron" />
    </button>}
    {open && <div id={id}>
      <div className={styles.toolbar}>
        <div className={styles.sort} aria-label={t('comments.sort')}>
          {(['relevance', 'time'] as const).map(value => <button type="button" key={value} disabled={feed.cooling} aria-pressed={order === value} onClick={() => {
            if (value === order) return;
            setOrder(value);
            void feed.load(value, undefined, true);
          }}>{t(value === 'relevance' ? 'comments.top' : 'comments.newest')}</button>)}
        </div>
        {!!feed.page?.comments.length && <span className={styles.count}>{t('comments.loaded').replace('{count}', feed.page.comments.length.toLocaleString(locale))}</span>}
      </div>
      <ul className={styles.list}>{feed.page?.comments.map(c => <Comment key={`${order}:${c.id}`} comment={c} videoId={videoId} order={order} locale={locale} />)}</ul>
      <FeedStatus feed={feed} locale={locale} onLoad={() => void feed.load(order, feed.page?.nextCursor)} />
      <p className={styles.note}>{t('comments.note')}</p>
    </div>}
  </section>;
}
