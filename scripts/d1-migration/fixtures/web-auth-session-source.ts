import { cache } from 'react';
import { isAuthApiError, isAuthRetryableFetchError } from '@supabase/supabase-js';
import { createSupabaseServerClient } from '../supabase/server';
import { AUTH_TIMEOUT_ERROR_CODE, AuthTimeoutError, boundAuthCall } from '../supabase/auth-bound';
import { getDb, userProfile, userRoleAssignment, eq } from '@tsukimi/db';
import type { ActionDeadline } from '../actions/action-deadline';

export interface AuthSession {
  supabaseUserId: string;
  email: string | null;
  profile: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    statusMessage: string | null;
    bio: string | null;
    oshiChannelId: string | null;
    accentColor: string | null;
    themePreference: 'dark' | 'light';
    uiLanguage: string;
    /** Set once the viewer ticked "don't show again" on the AI-subtitle notice. */
    aiSubtitleNoticeAckAt: Date | null;
    subtitleAppearance?: unknown;
    onboardedAt: Date | null;
  } | null;
  roles: ('admin' | 'moderator')[];
}

type ServerAuth = Awaited<ReturnType<typeof createSupabaseServerClient>>['auth'];
type UserAnswer = Awaited<ReturnType<ServerAuth['getUser']>>;

/** Auth answered with an upstream failure, not a verdict about the session. */
export class AuthUnavailableError extends Error {
  constructor(cause: unknown) {
    super('Supabase Auth is unavailable');
    this.name = 'AuthUnavailableError';
    this.cause = cause;
  }
}

/**
 * A transport failure or a 5xx from Auth. A 4xx (missing session, expired or
 * reused refresh token) is a real answer: the visitor is signed out.
 */
export function isAuthUnavailableError(error: unknown): boolean {
  if (error instanceof AuthTimeoutError || isAuthRetryableFetchError(error)) return true;
  return isAuthApiError(error) && (error.status >= 500 || error.code === AUTH_TIMEOUT_ERROR_CODE);
}

export interface LoadSessionOptions {
  /** Bound the Auth and profile steps against one action budget. */
  deadline?: ActionDeadline;
  /**
   * `'anonymous'` (default) reads an Auth failure as "no session", the right
   * answer for page renders: an Auth outage degrades to the public view rather
   * than a 500. `'throw'` raises `AuthUnavailableError` for transport and
   * upstream failures so a client that already knows the visitor is signed in
   * is never repainted as anonymous.
   */
  authErrors?: 'anonymous' | 'throw';
}

/**
 * Resolve the signed-in user without request memoization.
 *
 * Render code calls `getSession()`. This entry point exists for server actions
 * that thread a deadline through the Auth and profile steps; React's `cache()`
 * is inert while an action runs, so nothing is lost by bypassing it there.
 */
export async function loadSession(opts: LoadSessionOptions = {}): Promise<AuthSession | null> {
  const phase = <T>(label: string, run: () => PromiseLike<T>): Promise<T> =>
    opts.deadline ? opts.deadline.phase(label, run) : Promise.resolve(run());
  if (isDevAuthEnabled()) return phase('db:profile', getDevSession);

  let answer: UserAnswer;
  try {
    answer = await phase('auth', async () => {
      const supabase = await createSupabaseServerClient();
      return boundAuthCall(supabase, () => supabase.auth.getUser(), { signal: opts.deadline?.signal });
    });
  } catch (err) {
    // The budget expired: the SDK's retries are refused from here on. A render
    // degrades to the public view; an action reports Auth as unavailable.
    if (!(err instanceof AuthTimeoutError)) throw err;
    if (opts.authErrors === 'throw') throw new AuthUnavailableError(err);
    return null;
  }
  const { data: { user }, error } = answer;
  if (error && opts.authErrors === 'throw' && isAuthUnavailableError(error)) {
    throw new AuthUnavailableError(error);
  }
  if (!user) return null;

  const rows = await phase('db:profile', () => getDb()
    .select({
      profile: userProfile,
      role: userRoleAssignment.role,
    })
    .from(userProfile)
    .leftJoin(userRoleAssignment, eq(userRoleAssignment.userId, userProfile.id))
    .where(eq(userProfile.supabaseUserId, user.id)));

  const profile = rows[0]?.profile ?? null;
  const roles = rows
    .map((r) => r.role)
    .filter((r): r is 'admin' | 'moderator' => r != null);

  return {
    supabaseUserId: user.id,
    email: user.email ?? null,
    profile: profile
      ? {
          id: profile.id,
          username: profile.username,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          statusMessage: profile.statusMessage,
          bio: profile.bio,
          oshiChannelId: profile.oshiChannelId,
          accentColor: profile.accentColor,
          themePreference: profile.themePreference === 'light' ? 'light' : 'dark',
          uiLanguage: profile.uiLanguage,
          aiSubtitleNoticeAckAt: profile.aiSubtitleNoticeAckAt,
          subtitleAppearance: profile.subtitleAppearance,
          onboardedAt: profile.onboardedAt,
        }
      : null,
    roles,
  };
}

/**
 * Get the currently signed-in user, or null. Cached per-request via React
 * cache() so layout + page + components can call it without duplicating the
 * Supabase round-trip.
 */
export const getSession = cache((): Promise<AuthSession | null> => loadSession());

export function isAdmin(session: AuthSession | null): boolean {
  return !!session?.roles.includes('admin');
}

function isDevAuthEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.TSUBAKI_DEV_AUTH === '1';
}

async function getDevSession(): Promise<AuthSession> {
  const db = getDb();
  const supabaseUserId = '00000000-0000-4000-8000-000000000001';
  const username = 'dev_viewer';
  const displayName = 'Dev Viewer';
  const now = new Date();

  await db
    .insert(userProfile)
    .values({
      supabaseUserId,
      username,
      displayName,
      statusMessage: 'Local development account',
      onboardedAt: now,
    })
    .onConflictDoNothing({ target: userProfile.supabaseUserId });

  const rows = await db
    .select({ profile: userProfile, role: userRoleAssignment.role })
    .from(userProfile)
    .leftJoin(userRoleAssignment, eq(userRoleAssignment.userId, userProfile.id))
    .where(eq(userProfile.supabaseUserId, supabaseUserId));

  const profile = rows[0]?.profile;
  if (!profile) throw new Error('Failed to create dev profile.');

  const roles = rows
    .map((r) => r.role)
    .filter((r): r is 'admin' | 'moderator' => r != null);

  return {
    supabaseUserId,
    email: 'dev@example.local',
    profile: {
      id: profile.id,
      username: profile.username,
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
      statusMessage: profile.statusMessage,
      bio: profile.bio,
      oshiChannelId: profile.oshiChannelId,
      accentColor: profile.accentColor,
      themePreference: profile.themePreference === 'light' ? 'light' : 'dark',
      uiLanguage: profile.uiLanguage,
      aiSubtitleNoticeAckAt: profile.aiSubtitleNoticeAckAt,
      subtitleAppearance: profile.subtitleAppearance,
      onboardedAt: profile.onboardedAt,
    },
    roles,
  };
}
