'use server';

import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1AdminModerationStore } from '@/lib/admin/d1-moderation-store';

import { revalidatePath, revalidateTag } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import { getDb, channel, channelPlatformLink, eq, and, usablePlatformAvatarUrl } from '@tsukimi/db';
import { youtubeAdapter, twitchAdapter, PlatformError } from '@tsukimi/platform';
import { getSession, isAdmin } from '@/lib/auth/session';

const AddChannelSchema = z.object({
  url: z.string().min(3).max(500),
  platform: z.enum(['youtube', 'twitch']),
});

export type AddChannelResult = { ok: true; slug: string } | { ok: false; error: string };

export async function addChannelAction(_prev: unknown, formData: FormData): Promise<AddChannelResult> {
  const session = await getSession();
  if (!isAdmin(session)) return { ok: false, error: 'Not authorized.' };

  const parsed = AddChannelSchema.safeParse({
    url: formData.get('url'),
    platform: formData.get('platform'),
  });
  if (!parsed.success) {
    return { ok: false, error: 'Invalid input.' };
  }

  const adapter = parsed.data.platform === 'youtube' ? youtubeAdapter : twitchAdapter;
  let resolved;
  try {
    resolved = await adapter.resolveChannel(parsed.data.url);
  } catch (err) {
    if (err instanceof PlatformError) {
      return { ok: false, error: `Could not resolve channel: ${err.message}` };
    }
    return { ok: false, error: 'Channel resolution failed.' };
  }

  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();

  // De-dup by (platform, platformChannelId). Single LEFT JOIN — fetch both
  // the link row and the joined channel slug in one round-trip.
  const linkExisting = native ? await native.existingPlatform(resolved.platform, resolved.platformChannelId) : await db!
    .select({
      channelId: channelPlatformLink.channelId,
      channelSlug: channel.slug,
    })
    .from(channelPlatformLink)
    .leftJoin(channel, eq(channel.id, channelPlatformLink.channelId))
    .where(
      and(
        eq(channelPlatformLink.platform, resolved.platform),
        eq(channelPlatformLink.platformChannelId, resolved.platformChannelId),
      ),
    )
    .limit(1);

  if (linkExisting[0]) {
    if (linkExisting[0].channelSlug) {
      return { ok: false, error: `Already added as ${linkExisting[0].channelSlug}.` };
    }
  }

  const slugBase = slugify(resolved.handle ?? resolved.displayName);
  const slug = native ? await native.uniqueSlug(slugBase) : await uniqueSlug(db!, slugBase);

  const resolvedAvatarUrl = usablePlatformAvatarUrl(resolved.avatarUrl);
  const initialMediaRefreshedAt = resolvedAvatarUrl || resolved.bannerUrl ? new Date() : null;

  const values = {
    slug, displayName: resolved.displayName, description: resolved.description,
    country: resolved.country, primaryPlatform: resolved.platform,
    avatarUrl: resolvedAvatarUrl, bannerUrl: resolved.bannerUrl,
    ...(initialMediaRefreshedAt ? { mediaRefreshedAt: initialMediaRefreshedAt } : {}),
    reviewStatus: 'pending' as const,
  };
  const account = { platform: resolved.platform, platformChannelId: resolved.platformChannelId, platformHandle: resolved.handle };
  const inserted = native ? [await native.createChannel(values, account)] : await db!.insert(channel).values(values).returning({ id: channel.id, slug: channel.slug });
  if (!native) await db!.insert(channelPlatformLink).values({ channelId: inserted[0]!.id, ...account });

  revalidatePath('/admin/channels');
  return { ok: true, slug: inserted[0]!.slug };
}

export async function approveChannelAction(channelId: string): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateChannel(channelId, { reviewStatus: 'approved', updatedAt: new Date() });
  else await db!.update(channel).set({ reviewStatus: 'approved', updatedAt: new Date() }).where(eq(channel.id, channelId));
  revalidatePath('/admin/channels');
  revalidatePublicPath('/');
}

export async function rejectChannelAction(channelId: string): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateChannel(channelId, { reviewStatus: 'rejected', updatedAt: new Date() });
  else await db!.update(channel).set({ reviewStatus: 'rejected', updatedAt: new Date() }).where(eq(channel.id, channelId));
  revalidatePath('/admin/channels');
  // Takedowns must invalidate at least as hard as approvals: purge the public
  // pages and the tagged channel-directory caches. (/api/channels/index caches
  // only at the CDN via Cache-Control, so its 5-min TTL just has to lapse.)
  revalidatePublicPath('/');
  revalidateTag('list-all-channels', 'max');
}

export async function setChannelActiveAction(channelId: string, isActive: boolean): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateChannel(channelId, { isActive, updatedAt: new Date() });
  else await db!.update(channel).set({ isActive, updatedAt: new Date() }).where(eq(channel.id, channelId));
  revalidatePath('/admin/channels');
  revalidatePublicPath('/');
  revalidateTag('list-all-channels', 'max');
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/^@/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'channel';
}

async function uniqueSlug(db: ReturnType<typeof getDb>, base: string): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`;
    const hit = await db.select({ id: channel.id }).from(channel).where(eq(channel.slug, candidate)).limit(1);
    if (hit.length === 0) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}
