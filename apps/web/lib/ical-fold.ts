/**
 * RFC 5545 helpers for the per-channel iCalendar feed at
 * `/channel/[slug]/schedule.ics`. Kept dependency-free so the route handler
 * doesn't pull a node-ical adapter just to stringify a few VEVENTs.
 */

/**
 * Escape a TEXT-valued property per RFC 5545 §3.3.11. Order matters: the
 * backslash must be replaced first so subsequent escapes don't double-encode
 * their own leading backslash.
 */
export function escapeIcalText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n/g, '\\n')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

/**
 * Format a Date as a UTC iCalendar DATE-TIME (`YYYYMMDDTHHMMSSZ`, no
 * separators) per RFC 5545 §3.3.5.
 *
 * Accepts `Date | string` because `unstable_cache` JSON-serializes Date
 * fields when returning a stale entry; timestamp columns pulled from a
 * cache hit arrive as ISO strings rather than Date instances. Matches the
 * defensive shape adopted in feed.xml's `rfc822` after the same class of
 * 500 surfaced in production logs.
 */
export function formatIcalUtc(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  const y = date.getUTCFullYear().toString().padStart(4, '0');
  const mo = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const d = date.getUTCDate().toString().padStart(2, '0');
  const h = date.getUTCHours().toString().padStart(2, '0');
  const mi = date.getUTCMinutes().toString().padStart(2, '0');
  const s = date.getUTCSeconds().toString().padStart(2, '0');
  return `${y}${mo}${d}T${h}${mi}${s}Z`;
}

/**
 * Fold a single content line to 75 octets per RFC 5545 §3.1. Continuation
 * lines are prefixed with a single space ("a CRLF followed by a single
 * linear white-space character"). We measure in UTF-8 bytes, not characters,
 * so multi-byte chars (CJK in member names and stream titles) don't push a
 * folded line past the 75-octet limit.
 */
function foldIcalLine(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;

  const out: string[] = [];
  let segStart = 0;
  let segBytes = 0;
  let limit = 75;

  // Iterate by codepoint (`for (const ch of line)`) so we never split inside
  // a multi-byte UTF-8 sequence — slicing by UTF-16 code units could break a
  // surrogate pair (e.g. an emoji in a stream title) in half.
  let i = 0;
  for (const ch of line) {
    const chBytes = enc.encode(ch).length;
    if (segBytes + chBytes > limit) {
      out.push(sliceByCodepoint(line, segStart, i));
      segStart = i;
      segBytes = chBytes;
      limit = 74; // continuation lines reserve 1 byte for the leading space
    } else {
      segBytes += chBytes;
    }
    i++;
  }
  out.push(sliceByCodepoint(line, segStart, i));

  return out.map((seg, idx) => (idx === 0 ? seg : ` ${seg}`)).join('\r\n');
}

/** Slice a string by codepoint indices (NOT UTF-16 code unit offsets). */
function sliceByCodepoint(s: string, start: number, end: number): string {
  let out = '';
  let i = 0;
  for (const ch of s) {
    if (i >= end) break;
    if (i >= start) out += ch;
    i++;
  }
  return out;
}

/**
 * Join a list of already-formed iCalendar content lines with CRLF, folding
 * each to 75 octets. Use this on the final document so VCALENDAR / VEVENT
 * boundary lines (short, ASCII-only) and TEXT properties (potentially long,
 * CJK-heavy) all flow through one pass.
 */
export function joinIcalLines(lines: string[]): string {
  return lines.map(foldIcalLine).join('\r\n');
}
