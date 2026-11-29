/**
 * Same-origin validation for user-supplied `?next=` redirect targets.
 *
 * Lives here rather than inside a route file because two independent flows
 * consume it — the OAuth callback and the welcome/onboarding flow — and they
 * had drifted: the callback carried the protocol-relative check while
 * `/welcome` tested only `startsWith('/')`. That gap is a live open redirect,
 * because `//attacker.example` starts with `/` yet resolves to an external
 * origin the moment it is handed to a URL constructor or `router.push()`:
 *
 *   new URL('//attacker.example', 'https://app.example/welcome')
 *     -> https://attacker.example/
 *
 * The rules, in order:
 *   - must be a non-empty string beginning with `/`
 *   - the SECOND character must not be `/` or `\` — this is the entire
 *     protocol-relative bypass, and `\` matters because browsers normalise
 *     backslashes to forward slashes in the authority position
 *   - must not resolve to a different origin when parsed against a base
 *
 * Anything failing the check degrades to `/` rather than throwing; a bad
 * `next` is an attacker probe or a stale link, not an error worth surfacing.
 */

/** Fallback destination for any rejected value. */
const SAFE_DEFAULT = '/';

export function sanitizeNextParam(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return SAFE_DEFAULT;
  if (raw[0] !== '/') return SAFE_DEFAULT;
  // Protocol-relative (`//host`) and the backslash variant (`/\host`).
  if (raw.length >= 2 && (raw[1] === '/' || raw[1] === '\\')) return SAFE_DEFAULT;

  // Belt-and-braces: resolve against an opaque base and require the origin to
  // survive unchanged. Catches control characters and other exotica that the
  // prefix checks above do not model, and costs nothing on the happy path.
  try {
    const base = 'https://tsubaki.invalid';
    const resolved = new URL(raw, base);
    if (resolved.origin !== base) return SAFE_DEFAULT;
  } catch {
    return SAFE_DEFAULT;
  }

  return raw;
}
