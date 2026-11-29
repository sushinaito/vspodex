import { redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getDb, channel, asc, visibleChannel } from '@tsukimi/db';
import { getSession } from '@/lib/auth/session';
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
  searchParams: Promise<{ next?: string }>;
}) {
  const session = await getSession();
  if (!session) redirect('/login?next=/welcome');
  if (!session.profile) {
    redirect('/login?error=profile_setup_pending');
  }

  const sp = await searchParams;
  // `startsWith('/')` alone accepts `//attacker.example`, which resolves to an
  // external origin once the client hands it to router.push(). Share the
  // OAuth callback's rule instead of re-deriving it here.
  //
  // A signed-out visit to this page becomes `/login?next=/welcome`, and the
  // callback forwards that `next` verbatim — so the wizard's own URL can
  // arrive as its destination. That is nowhere to resume; fold it to home.
  const sanitized = sanitizeNextParam(sp.next);
  const next = sanitized === '/welcome' ? '/' : sanitized;

  // The wizard is first-run only. Everything it sets is editable in Settings,
  // and re-rendering it for an onboarded profile is how a stale `next` used
  // to bounce people straight back here after Continue.
  if (session.profile.onboardedAt) redirect(next);

  const db = getDb();
  const rows = await db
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
