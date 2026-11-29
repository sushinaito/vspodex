export const FEEDBACK_CATEGORIES = ['bug', 'idea', 'other'] as const;

export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

export const MAX_FEEDBACK_BODY_LENGTH = 2000;
export const MAX_FEEDBACK_PAGE_PATH_LENGTH = 512;
export const MAX_FEEDBACK_USER_AGENT_LENGTH = 256;
/** Lifetime rows per signed-in profile. */
export const MAX_FEEDBACK_PER_PROFILE = 30;
/** Lifetime anonymous rows per hashed sender address. */
export const MAX_FEEDBACK_PER_IP = 10;
/**
 * Anonymous rows accepted table-wide per rolling day. Bounds what a
 * distributed spam run can add: 200 × ~3 KB ≈ 600 KB/day at the very worst,
 * and MAX_FEEDBACK_TOTAL still caps the table as a whole.
 */
export const MAX_ANON_FEEDBACK_PER_DAY = 200;
export const MAX_FEEDBACK_TOTAL = 2_000;
export const FEEDBACK_RATE_LIMIT = 3;
export const FEEDBACK_RATE_WINDOW_MS = 60 * 1000;

export function isFeedbackCategory(value: unknown): value is FeedbackCategory {
  return (
    typeof value === 'string' &&
    (FEEDBACK_CATEGORIES as readonly string[]).includes(value)
  );
}

/**
 * Accept only a short trimmed body. Reject the raw string before trim when it
 * already exceeds the ceiling so a 10 MB paste never becomes work.
 */
export function normalizeFeedbackBody(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length > MAX_FEEDBACK_BODY_LENGTH) return null;
  const trimmed = value.trim();
  if (trimmed.length < 1) return null;
  return trimmed;
}

/**
 * The path the dialog was opened from, kept only when it is a plain same-site
 * path. Anything else (absolute URLs, protocol-relative, control characters)
 * is not context worth storing.
 */
export function normalizeFeedbackPagePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  if (value.length > MAX_FEEDBACK_PAGE_PATH_LENGTH) return null;
  if (/[\s<>"'\\]/.test(value)) return null;
  return value;
}

/** Bounded free-form context (user agent); truncation is fine here. */
export function truncateFeedbackText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}
