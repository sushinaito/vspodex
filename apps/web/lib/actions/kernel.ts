/**
 * The server-action kernel — the steps every action repeats.
 *
 * All ~71 actions hand-rolled the same preamble (resolve session → resolve
 * profile → decide the anonymous failure mode) and defined their own
 * success/failure envelope. The kernel owns both decisions once:
 *
 *  - {@link requireProfile} for actions whose anonymous failure mode is a
 *    thrown error (the favorites/notes/admin protocol).
 *  - {@link ActionResult} as the shared value-reporting envelope for actions
 *    that return failures instead of throwing.
 */
import { getSession } from '@/lib/auth/session';

/** Resolve the signed-in profile or throw 'Not signed in.'. */
export async function requireProfile() {
  const session = await getSession();
  if (!session?.profile) throw new Error('Not signed in.');
  return session.profile;
}

/**
 * Shared success/failure envelope. Actions that report errors as values
 * return this instead of redefining a per-file variant. `ActionResult<void>`
 * (the common "just signals completion" case) is `{ ok: true }` with no
 * `data` field, matching the shape existing call sites construct.
 */
export type ActionResult<T = void> = [T] extends [void]
  ? { ok: true } | { ok: false; error: string }
  : { ok: true; data: T } | { ok: false; error: string };
