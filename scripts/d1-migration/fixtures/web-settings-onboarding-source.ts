'use server';

import { cookies } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import {
  and,
  channel,
  eq,
  getDb,
  inArray,
  isNull,
  sql,
  userFavorite,
  userProfile,
  visibleChannel,
} from '@tsukimi/db';
import { getSession } from '@/lib/auth/session';
import { getRequestLocale } from '@/lib/i18n-server';
import { translate } from '@/lib/i18n';
import { ACCENT_HEX } from '@/lib/accent-on';
import { consume, ipFromHeaders } from '@/lib/security/rate-limit';
import { OnboardingSelectionSchema } from '@/lib/onboarding-input';
import { hasCompletedOnboarding } from '@/lib/onboarding';
import type { ActionResult } from './kernel';

const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

type CompleteOnboardingResult = ActionResult<{
  /** The accent the profile ended up with, so the client can paint it before
   *  the soft navigation — the pre-paint script only reads the cookie on a
   *  full document load. */
  accentColor: string | null;
}>;

/**
 * Save the user's welcome-flow choices and mark onboarding complete.
 *
 * The client sends only what the picker owns: the channels to follow and
 * which of them (if any) to feature. Appearance is derived HERE from state
 * the server already holds — an accent the user chose earlier is kept, else
 * the featured channel's signature colour is used — and the theme is left
 * alone entirely. The old flow echoed a render-time snapshot of both back
 * from the client, which silently overwrote a theme toggled in the header
 * (or as an anonymous visitor) between page load and Continue.
 */
export async function completeOnboardingAction(input: unknown): Promise<CompleteOnboardingResult> {
  const session = await getSession();
  const locale = await getRequestLocale(session);
  if (!session?.profile) return { ok: false, error: translate(locale, 'profile.error.notSignedIn') };

  // Same first-run invariant the welcome page enforces. Without this, an
  // authenticated client can replay the action after onboarding and run the
  // batch-follow / profile mutation again against their own account. Keep
  // this before the IP gate so a harmless replay does not consume shared-NAT
  // allowance. The transaction repeats the invariant atomically below.
  if (hasCompletedOnboarding(session.profile.onboardedAt)) {
    return { ok: false, error: translate(locale, 'welcome.error.alreadyOnboarded') };
  }

  // Per-IP onboarding rate limit. The threat is a fake-account farm signing
  // up many OAuth identities from the same IP and personalizing each one
  // (oshi pick, follows) to make spam profiles look authentic. 20 / hour per
  // IP is well above legitimate use (real users finish onboarding once,
  // maybe re-tweak a couple of times) but throttles farms.
  const gate = consume(`onboard:${ipFromHeaders(await headers())}`, 20, 60 * 60 * 1000);
  if (!gate.allowed) return { ok: false, error: translate(locale, 'welcome.error.rateLimited') };

  const parsed = OnboardingSelectionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: translate(locale, 'profile.error.invalidInput') };
  }
  const { followedChannelIds, oshiChannelId } = parsed.data;
  const profile = session.profile;

  const db = getDb();
  // The client receives only visible channels, but the action is an authority
  // boundary: reject a forged/de-listed id before either featuring or
  // following it. This is one bounded lookup for at most 12 ids, and it also
  // yields the featured channel's accent without a second query.
  const eligibleChannels = followedChannelIds.length > 0
    ? await db
        .select({ id: channel.id, accentColor: channel.accentColor })
        .from(channel)
        .where(and(visibleChannel, inArray(channel.id, followedChannelIds)))
    : [];
  if (eligibleChannels.length !== followedChannelIds.length) {
    return { ok: false, error: translate(locale, 'profile.error.invalidInput') };
  }

  // `channel.accent_color` is free text maintained by the worker seed, so the
  // same #rrggbb gate every other accent writer applies runs here too.
  const oshiAccent = eligibleChannels.find((c) => c.id === oshiChannelId)?.accentColor ?? null;
  const accentColor =
    profile.accentColor ?? (oshiAccent && ACCENT_HEX.test(oshiAccent) ? oshiAccent : null);

  // "No featured oshi" from the picker clears a stored oshi ONLY when the
  // stored one was actually on offer. A profile whose oshi has since been
  // de-listed (rejected / deactivated) renders the picker with nothing
  // selected; treating that as an explicit "clear" would silently drop a
  // choice the user never revisited.
  const resolvedOshiId =
    oshiChannelId ?? (await keepHiddenOshi(db, profile.oshiChannelId));

  const claimed = await db.transaction(async (tx) => {
    const claimedRows = await tx
      .update(userProfile)
      .set({
        oshiChannelId: resolvedOshiId,
        accentColor,
        onboardedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(userProfile.id, profile.id), isNull(userProfile.onboardedAt)))
      .returning({ id: userProfile.id });

    // This row lock is the first-writer claim shared by complete and skip.
    // A concurrent loser must not append favorites or overwrite appearance.
    if (!claimedRows[0]) return false;

    if (followedChannelIds.length === 0) return true;

    const maxRows = await tx
      .select({ max: sql<number | null>`MAX(${userFavorite.displayOrder})` })
      .from(userFavorite)
      .where(eq(userFavorite.userId, profile.id));
    const firstOrder = (maxRows[0]?.max ?? -1) + 1;

    await tx
      .insert(userFavorite)
      .values(
        followedChannelIds.map((channelId, index) => ({
          userId: profile.id,
          channelId,
          displayOrder: firstOrder + index,
        })),
      )
      .onConflictDoNothing({ target: [userFavorite.userId, userFavorite.channelId] });

    return true;
  });

  if (!claimed) {
    return { ok: false, error: translate(locale, 'welcome.error.alreadyOnboarded') };
  }

  // Only the accent cookie moves: the theme cookie already reflects whatever
  // the user last toggled and this action no longer has an opinion on it.
  const jar = await cookies();
  if (accentColor) {
    jar.set('ts-accent', accentColor, { path: '/', maxAge: COOKIE_MAX_AGE, sameSite: 'lax' });
  } else {
    jar.delete('ts-accent');
  }

  revalidatePath('/favorites');
  revalidatePath('/settings');
  revalidatePath('/profile');
  return { ok: true, data: { accentColor } };
}

/**
 * The stored oshi to keep when the picker submitted none: the existing id if
 * it is no longer visible (so it was never offered), otherwise null.
 */
async function keepHiddenOshi(
  db: ReturnType<typeof getDb>,
  storedOshiId: string | null,
): Promise<string | null> {
  if (!storedOshiId) return null;
  const visible = await db
    .select({ id: channel.id })
    .from(channel)
    .where(and(visibleChannel, eq(channel.id, storedOshiId)))
    .limit(1);
  return visible.length > 0 ? null : storedOshiId;
}

/**
 * Dismiss the wizard without changing any existing choices. Navigation stays
 * client-owned so both completion and skipping resume the same safe `next`
 * destination resolved by the welcome page.
 */
export async function skipOnboardingAction(): Promise<ActionResult> {
  const session = await getSession();
  const locale = await getRequestLocale(session);
  if (!session?.profile) return { ok: false, error: translate(locale, 'profile.error.notSignedIn') };
  if (hasCompletedOnboarding(session.profile.onboardedAt)) return { ok: true };

  const db = getDb();
  await db
    .update(userProfile)
    .set({ onboardedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(userProfile.id, session.profile.id), isNull(userProfile.onboardedAt)));

  return { ok: true };
}
