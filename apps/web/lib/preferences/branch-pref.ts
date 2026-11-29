/**
 * The viewer's default branch for the home feed — the JP / EN control that
 * used to sit in the feed's top strip, now a preference set once in
 * /settings.
 *
 * A COOKIE, not localStorage like the rest of `ui-prefs`, and that is
 * load-bearing. The home feed is `force-static` and CDN-cached, shared
 * byte-for-byte by every visitor; it cannot read a per-device preference at
 * render time without going dynamic for everybody. `middleware.ts` reads this
 * cookie at the edge instead and rewrites `/` onto the existing dynamic twin
 * (`/feed?branch=…`) — the same rewrite `/?branch=jp` already triggers today.
 * So the default view stays a CDN hit for the majority who never set this,
 * and only the visitors who opt in pay a per-request render.
 *
 * Same reason `theme`, `ts-accent` and `ts-locale` are cookies: something
 * outside React has to see them before the page renders.
 *
 * Absent cookie means "All" — never write the string 'ALL'. A branch filter
 * that has to be spelled out to mean "no filter" is one typo away from
 * filtering everything out.
 */

export const BRANCH_COOKIE = 'ts-branch';

/** One year. Matches the locale cookie — a preference, not a session. */
const BRANCH_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/** `null` is "All" — no branch filter. */
export type BranchPref = 'JP' | 'EN' | null;

/**
 * Narrow an untrusted cookie value. Anything that isn't exactly `JP` or `EN`
 * (a stale value, a hand-edited cookie, an empty string) degrades to "All"
 * rather than filtering on a branch that does not exist.
 */
export function parseBranchPref(raw: string | null | undefined): BranchPref {
  if (raw === 'JP' || raw === 'EN') return raw;
  return null;
}

/**
 * The branch param middleware should inject for this request, or `null` to
 * leave the request alone. Lowercase, because that is the shape
 * `readBranchParam` and every existing `?branch=` link use.
 *
 * Pure and exported so the routing decision is testable without a
 * `NextRequest` — this one function decides whether the site's
 * highest-traffic route is a CDN hit or a per-request render, so it is worth
 * pinning down. Three properties it must keep:
 *
 *   - **No cookie → no injection.** The default view stays a plain CDN hit;
 *     otherwise every visitor costs a function invocation for a preference
 *     almost nobody sets.
 *   - **Explicit `?branch=` wins.** A shared link filters the way its author
 *     meant it to, whatever the recipient saved.
 *   - **`/` only.** Other routes own their filters explicitly and must not be
 *     changed by a home-only preference.
 */
export function branchOverrideFor(opts: {
  pathname: string;
  hasExplicitBranch: boolean;
  cookie: string | null | undefined;
}): 'jp' | 'en' | null {
  if (opts.pathname !== '/') return null;
  if (opts.hasExplicitBranch) return null;
  const pref = parseBranchPref(opts.cookie);
  return pref === 'JP' ? 'jp' : pref === 'EN' ? 'en' : null;
}

/** Client-side read. Returns "All" on the server and in privacy modes. */
export function readBranchPref(): BranchPref {
  if (typeof document === 'undefined') return null;
  const m = /(?:^|;\s*)ts-branch=(JP|EN)(?:;|$)/.exec(document.cookie);
  return parseBranchPref(m?.[1]);
}

/**
 * Client-side write. Passing `null` deletes the cookie rather than storing a
 * sentinel, so "All" is the absence of a preference and middleware has
 * nothing to inject.
 *
 * `SameSite=Lax` matches the locale/accent cookies: the value only ever
 * affects a top-level GET of our own pages.
 */
export function writeBranchPref(next: BranchPref): void {
  if (typeof document === 'undefined') return;
  document.cookie = next
    ? `${BRANCH_COOKIE}=${next}; path=/; max-age=${BRANCH_COOKIE_MAX_AGE}; samesite=lax`
    : `${BRANCH_COOKIE}=; path=/; max-age=0; samesite=lax`;
}
