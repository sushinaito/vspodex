import { NextResponse, type NextRequest } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { sanitizeNextParam } from '@/lib/security/next-param';
import { getCallbackProfileStore } from '@/lib/auth/callback-profile-store';
import { getOrCreateProfile } from '@/lib/auth/create-profile';
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  detectLocaleFromHeaders,
  parseLocale,
} from '@/lib/i18n';

/**
 * OAuth callback. Supabase redirects here after a user completes sign-in with
 * Google or Discord. We exchange the `code` for a session, then ensure a
 * `user_profile` row exists for them (creating one with a generated username
 * if they're new).
 */
export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get('code');
  // `next` is supplied by the login page so the user lands back where they
  // were before signing in. We MUST validate it as a same-origin relative
  // path before reflecting it back as a redirect — otherwise an attacker
  // can craft e.g. `/auth/callback?next=//evil.com/x` and the browser will
  // follow `https://ourdomain.com//evil.com/x` to `https://evil.com/x`,
  // turning a successful sign-in into an off-site redirect.
  const next = sanitizeNextParam(searchParams.get('next'));

  if (!code) {
    return NextResponse.redirect(`${origin}/login?error=missing_code`);
  }

  const supabase = await createSupabaseServerClient();
  const { error: exchangeError, data } = await supabase.auth.exchangeCodeForSession(code);
  if (exchangeError || !data.user) {
    return NextResponse.redirect(`${origin}/login?error=exchange_failed`);
  }

  // Ensure a user_profile row exists. Track whether the viewer has completed
  // the welcome flow so we can redirect first-time (and bailed-out) users
  // through it instead of dropping them on the home page.

  // Best request-level guess at the viewer's preferred UI locale. Used to
  // seed new profiles and to refresh un-onboarded ones (the welcome flow
  // doesn't yet ask for language, so this is their only signal).
  const initialLocale =
    parseLocale(request.cookies.get(LOCALE_COOKIE)?.value)
    ?? detectLocaleFromHeaders(request.headers)
    ?? DEFAULT_LOCALE;

  let needsOnboarding = false;
  try {
    const profiles = getCallbackProfileStore(data.user);
    const resolved = await getOrCreateProfile(profiles, data.user, initialLocale);
    needsOnboarding = resolved.profile.onboardedAt == null;
    if (resolved.existing && needsOnboarding) {
      // Only refresh a profile found at the start; a losing simultaneous
      // callback must preserve the winning request's stored locale.
      await profiles.refreshLocale(resolved.profile.id, initialLocale);
    }
  } catch {
    const params = new URLSearchParams({ error: 'profile_setup_pending' });
    if (next !== '/') params.set('next', next);
    return NextResponse.redirect(`${origin}/login?${params}`);
  }

  if (needsOnboarding) {
    const params = new URLSearchParams();
    if (next !== '/') params.set('next', next);
    const qs = params.toString();
    return NextResponse.redirect(`${origin}/welcome${qs ? `?${qs}` : ''}`);
  }

  return NextResponse.redirect(`${origin}${next}`);
}
