'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useViewer } from '@/components/auth/viewer-provider';
import { useI18n } from '@/components/i18n-provider';
import { sanitizeNextParam } from '@/lib/security/next-param';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import { loginHintKeyFor } from './_login-hint';

const KNOWN_CALLBACK_ERRORS = ['missing_code', 'exchange_failed', 'profile_setup_pending'];

export function LoginForm() {
  const { t } = useI18n();
  const params = useSearchParams();
  const error = params.get('error');
  const nextParam = params.get('next');
  const next = nextParam ?? '/';
  const hintKey = loginHintKeyFor(next);
  const [pending, setPending] = useState<'google' | 'discord' | null>(null);
  // Starting the OAuth redirect can fail before the viewer ever leaves the
  // page (provider misconfigured, network down, Supabase unreachable). That
  // used to be a console.error and a silently re-enabled button; the viewer
  // saw nothing. Surface it inline instead.
  const [startFailed, setStartFailed] = useState(false);

  async function signIn(provider: 'google' | 'discord') {
    setPending(provider);
    setStartFailed(false);
    try {
      const supabase = createSupabaseBrowserClient();
      const redirectTo = `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`;
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider,
        options: { redirectTo },
      });
      if (oauthError) throw oauthError;
    } catch (err) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('[login] could not start OAuth', err);
      }
      setStartFailed(true);
      setPending(null);
    }
  }

  return (
    <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center gap-6 px-4">
      {nextParam && !error && <SignedInRedirect next={nextParam} />}
      <div className="text-center">
        <h1 className="font-display text-3xl font-semibold text-[var(--ts-accent-text)]">{t('login.title')}</h1>
        <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">
          {t('login.description')}
        </p>
        {hintKey && (
          <p className="ts-login-hint mt-3 text-sm font-medium" data-testid="login-hint">
            {t(hintKey)}
          </p>
        )}
      </div>
      {error && (
        <div
          role="alert"
          className="ts-login-error w-full rounded-md border p-3 text-sm"
        >
          {error === 'missing_code' && t('login.error.missingCode')}
          {error === 'exchange_failed' && t('login.error.exchangeFailed')}
          {error === 'profile_setup_pending' && t('login.error.profileSetupPending')}
          {!KNOWN_CALLBACK_ERRORS.includes(error) && t('login.error.generic')}
        </div>
      )}
      {startFailed && (
        <div
          role="alert"
          className="ts-login-error w-full rounded-md border p-3 text-sm"
        >
          {t('login.error.oauthStart')}
        </div>
      )}
      <div className="flex w-full flex-col gap-3">
        <button
          type="button"
          onClick={() => signIn('google')}
          disabled={pending !== null}
          className="flex h-11 items-center justify-center gap-3 rounded-md border border-[hsl(var(--border))] bg-white text-sm font-medium text-gray-800 shadow-sm hover:bg-gray-50 disabled:opacity-60"
        >
          <GoogleLogo />
          {pending === 'google' ? t('login.googlePending') : t('login.google')}
        </button>
        <button
          type="button"
          onClick={() => signIn('discord')}
          disabled={pending !== null}
          className="flex h-11 items-center justify-center gap-3 rounded-md bg-[#5865F2] text-sm font-medium text-white shadow-sm hover:bg-[#4752C4] disabled:opacity-60"
        >
          <DiscordLogo />
          {pending === 'discord' ? t('login.discordPending') : t('login.discord')}
        </button>
      </div>
      <p className="text-center text-xs text-[hsl(var(--muted-foreground))]">
        {t('login.disclaimer')}
      </p>
      <p className="max-w-sm text-center text-xs leading-5 text-[hsl(var(--muted-foreground))]">
        {t('login.legalPrefix')}{' '}
        <Link href="/terms" className="ts-link">
          {t('login.legalTerms')}
        </Link>{' '}
        {t('login.legalAnd')}{' '}
        <Link href="/privacy" className="ts-link">
          {t('login.legalPrivacy')}
        </Link>{' '}
        {t('login.legalYoutubePrefix')}{' '}
        <a href="https://www.youtube.com/t/terms" className="ts-link" rel="noopener noreferrer">
          {t('login.legalYoutubeTerms')}
        </a>
        {t('login.legalYoutubeSuffix')}
      </p>
    </div>
  );
}

/**
 * An already-signed-in visitor sent here with a `next` (a stale tab, a link
 * shared from a signed-out session) goes straight on to it.
 *
 * Decided on the client from the viewer state the chrome already loads, so
 * /login gains no session read of its own. Waiting for `startup: 'ready'`
 * means the server has confirmed the session: a browser that only believes
 * it is signed in cannot bounce between /login and a page that redirects
 * back here.
 */
function SignedInRedirect({ next }: { next: string }) {
  const { profile, startup } = useViewer();
  const router = useRouter();
  useEffect(() => {
    if (profile && startup === 'ready') router.replace(sanitizeNextParam(next));
  }, [profile, startup, next, router]);
  return null;
}

function GoogleLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.258h2.908c1.702-1.567 2.684-3.875 2.684-6.615z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"
      />
    </svg>
  );
}

function DiscordLogo() {
  return (
    <svg width="20" height="16" viewBox="0 0 71 55" aria-hidden="true">
      <path
        fill="currentColor"
        d="M60.105 4.898A58.55 58.55 0 0 0 45.653.415a.22.22 0 0 0-.232.111c-.628 1.117-1.323 2.575-1.81 3.72-5.487-.823-10.946-.823-16.32 0-.488-1.17-1.21-2.604-1.84-3.72A.228.228 0 0 0 25.219.415C20.092 1.296 15.225 2.804 10.766 4.898a.207.207 0 0 0-.095.082C1.578 18.73-.944 32.144.293 45.39a.244.244 0 0 0 .093.166c6.073 4.46 11.955 7.167 17.728 8.962a.23.23 0 0 0 .249-.082 42.08 42.08 0 0 0 3.627-5.9.225.225 0 0 0-.123-.312 38.772 38.772 0 0 1-5.539-2.64.228.228 0 0 1-.022-.378c.372-.279.744-.569 1.1-.862a.22.22 0 0 1 .229-.03c11.626 5.31 24.211 5.31 35.7 0a.219.219 0 0 1 .232.027c.357.293.728.586 1.103.865a.228.228 0 0 1-.02.378 36.384 36.384 0 0 1-5.54 2.638.226.226 0 0 0-.121.313 47.249 47.249 0 0 0 3.624 5.897.225.225 0 0 0 .249.084c5.801-1.794 11.684-4.502 17.757-8.961a.228.228 0 0 0 .093-.164c1.48-15.314-2.48-28.618-10.497-40.412a.18.18 0 0 0-.093-.084zm-36.38 32.427c-3.497 0-6.38-3.211-6.38-7.156 0-3.944 2.827-7.156 6.38-7.156 3.583 0 6.438 3.24 6.382 7.156 0 3.945-2.827 7.156-6.382 7.156zm23.593 0c-3.498 0-6.38-3.211-6.38-7.156 0-3.944 2.826-7.156 6.38-7.156 3.582 0 6.437 3.24 6.38 7.156 0 3.945-2.798 7.156-6.38 7.156z"
      />
    </svg>
  );
}
