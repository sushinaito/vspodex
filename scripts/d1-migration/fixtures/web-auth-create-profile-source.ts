import { userProfile, eq, type DB } from '@tsukimi/db';
import { isAllowedAvatarUrl } from '@/lib/avatar-policy';

type SignupUser = { id: string; email?: string | null; user_metadata?: Record<string, unknown> };

function metadataText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export async function getOrCreateProfile(db: DB, user: SignupUser, locale: string) {
  const find = () => db.select({ id: userProfile.id, onboardedAt: userProfile.onboardedAt })
    .from(userProfile).where(eq(userProfile.supabaseUserId, user.id)).limit(1);
  const existing = (await find())[0];
  if (existing) return { profile: existing, existing: true };

  const meta = user.user_metadata ?? {};
  const candidate = metadataText(meta.preferred_username) ?? metadataText(meta.user_name) ?? user.email?.split('@')[0] ?? 'viewer';
  const base = candidate.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_]/g, '_').replace(/_{2,}/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'viewer';
  const avatar = metadataText(meta.avatar_url) ?? metadataText(meta.picture) ?? null;
  const values = {
    supabaseUserId: user.id,
    displayName: (metadataText(meta.full_name) ?? metadataText(meta.name) ?? user.email?.split('@')[0] ?? 'New viewer').slice(0, 200),
    avatarUrl: isAllowedAvatarUrl(avatar) ? avatar : null,
    uiLanguage: locale,
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    const username = attempt === 0 ? base : `${base}_${crypto.randomUUID().slice(0, 8)}`;
    const inserted = (await db.insert(userProfile).values({ ...values, username }).onConflictDoNothing()
      .returning({ id: userProfile.id, onboardedAt: userProfile.onboardedAt }))[0];
    if (inserted) return { profile: inserted, existing: false };
    // The conflict may be this same identity in another callback, not the
    // username. Never overwrite the winner's profile or metadata.
    const raced = (await find())[0];
    if (raced) return { profile: raced, existing: false };
  }
  throw new Error('Unable to allocate a username.');
}
