import { redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getDb, channel, asc, visibleChannel } from '@tsukimi/db';
import { getSession } from '@/lib/auth/session';
import { loginHref } from '@/lib/auth/login-href';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1RosterOptionsStore} from '@/lib/channels/d1-options-store';
import { sanitizeNextParam } from '@/lib/security/next-param';
import { getRequestLocale } from '@/lib/i18n-server';
import { translate } from '@/lib/i18n';
import { WelcomeFlow, type ChannelOption } from './_flow';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return {
    title: translate(locale, 'welcome.metadataTitle'),
  };
}

export default async function WelcomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const session = await getSession();
  // Keep the wizard's own `?next=` through sign-in so it still knows where
  // to resume afterwards.
  if (!session) redirect(loginHref('/welcome', sp));
  if (!session.profile) {
    redirect('/login?error=profile_setup_pending');
  }

  // `startsWith('/')` alone accepts `//attacker.example`, which resolves to an
  // external origin once the client hands it to router.push(). Share the
  // OAuth callback's rule instead of re-deriving it here.
  //
  // A signed-out visit to this page becomes `/login?next=/welcome`, and the
  // callback forwards that `next` verbatim — so the wizard's own URL can
  // arrive as its destination. That is nowhere to resume; fold it to home.
  const sanitized = sanitizeNextParam(typeof sp.next === 'string' ? sp.next : undefined);
  const next = sanitized === '/welcome' || sanitized.startsWith('/welcome?') ? '/' : sanitized;

  // The wizard is first-run only. Everything it sets is editable in Settings,
  // and re-rendering it for an onboarded profile is how a stale `next` used
  // to bounce people straight back here after Continue.
  if (session.profile.onboardedAt) redirect(next);

  const native = getNativeWebStore(createD1RosterOptionsStore);
  const rows = native ? await native.welcomeOptions() : await getDb()
    .select({
      id: channel.id,
      slug: channel.slug,
      displayName: channel.displayName,
      avatarUrl: channel.avatarUrl,
      accentColor: channel.accentColor,
      aliases: channel.aliases,
    })
    .from(channel)
    .where(visibleChannel)
    .orderBy(asc(channel.displayName));

  const channels: ChannelOption[] = rows.map((c) => ({
    id: c.id,
    slug: c.slug,
    displayName: c.displayName,
    avatarUrl: c.avatarUrl,
    accentColor: c.accentColor,
    aliases: c.aliases,
  }));

  return (
    <WelcomeFlow
      channels={channels}
      nextUrl={next}
      initial={{
        oshiChannelId: session.profile.oshiChannelId,
        displayName: session.profile.displayName,
      }}
    />
  );
}
