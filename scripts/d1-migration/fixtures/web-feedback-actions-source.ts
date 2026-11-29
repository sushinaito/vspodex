'use server';

/**
 * Product feedback from the settings page and the sidebar dialog. Signed-out
 * visitors may submit: the sender is then keyed by an HMAC of the client IP
 * instead of a profile. Deliberately does NOT call `revalidatePath` — success
 * is reported through the returned envelope, and public CDN families must not
 * re-render because someone sent feedback.
 */
import { createHmac } from 'node:crypto';
import { headers } from 'next/headers';
import { getDb, sql } from '@tsukimi/db';
import { getSession } from '@/lib/auth/session';
import { consume, ipFromHeaders } from '@/lib/security/rate-limit';
import type { TranslationKey } from '@/lib/i18n';
import {
  FEEDBACK_RATE_LIMIT,
  FEEDBACK_RATE_WINDOW_MS,
  MAX_ANON_FEEDBACK_PER_DAY,
  MAX_FEEDBACK_PER_IP,
  MAX_FEEDBACK_PER_PROFILE,
  MAX_FEEDBACK_TOTAL,
  MAX_FEEDBACK_USER_AGENT_LENGTH,
  isFeedbackCategory,
  normalizeFeedbackBody,
  normalizeFeedbackPagePath,
  truncateFeedbackText,
} from '@/lib/feedback';

export type SubmitFeedbackResult = { ok: true } | { ok: false; errorKey: TranslationKey };

/**
 * Stable per-sender key without storing the address. Keyed so the stored
 * hash cannot be reversed by hashing candidate addresses; `unknown` (no
 * platform header) collapses into one shared bucket, which is the
 * conservative side.
 */
function hashSender(ip: string): string {
  const secret =
    process.env.INTERNAL_API_SECRET || process.env.WEBSUB_SECRET || 'tsubaki-feedback';
  return createHmac('sha256', secret).update(ip).digest('hex').slice(0, 40);
}

export async function submitFeedbackAction(
  _prev: unknown,
  formData: FormData,
): Promise<SubmitFeedbackResult> {
  const category = formData.get('category');
  const body = normalizeFeedbackBody(formData.get('body'));
  if (!isFeedbackCategory(category) || body == null) {
    return { ok: false, errorKey: 'settings.feedbackErrorInvalid' };
  }

  // Honeypot: the real form ships this field hidden and empty. A filled value
  // is a bot — answer as if it worked, store nothing, spend no database work.
  const honeypot = formData.get('website');
  if (typeof honeypot === 'string' && honeypot.length > 0) return { ok: true };

  const session = await getSession();
  const profileId = session?.profile?.id ?? null;
  const requestHeaders = await headers();
  const ip = ipFromHeaders(requestHeaders);
  const ipHash = hashSender(ip);
  const pagePath = normalizeFeedbackPagePath(formData.get('pagePath'));
  const userAgent = truncateFeedbackText(
    requestHeaders.get('user-agent'),
    MAX_FEEDBACK_USER_AGENT_LENGTH,
  );

  const gate = consume(
    profileId ? `product-feedback:${profileId}` : `product-feedback:ip:${ip}`,
    FEEDBACK_RATE_LIMIT,
    FEEDBACK_RATE_WINDOW_MS,
  );
  if (!gate.allowed) return { ok: false, errorKey: 'settings.feedbackErrorRateLimited' };

  const db = getDb();
  // One round-trip: count the sender and the table, then insert only when
  // every ceiling still has room. Signed-in senders are capped per profile;
  // anonymous senders per hashed address AND per rolling day table-wide, so
  // neither an account farm nor a botnet walking the per-minute limiter on
  // every isolate can fill the free-tier database.
  const senderCeiling = profileId
    ? sql`usage.profile_total < ${MAX_FEEDBACK_PER_PROFILE}`
    : sql`usage.sender_total < ${MAX_FEEDBACK_PER_IP} AND usage.anon_day < ${MAX_ANON_FEEDBACK_PER_DAY}`;
  const rows = (await db.execute(sql`
    WITH usage AS (
      SELECT
        (SELECT count(*) FROM user_feedback WHERE user_id = ${profileId}::uuid) AS profile_total,
        (SELECT count(*) FROM user_feedback WHERE user_id IS NULL AND ip_hash = ${ipHash}) AS sender_total,
        (SELECT count(*) FROM user_feedback
          WHERE user_id IS NULL AND created_at > now() - interval '24 hours') AS anon_day,
        (SELECT count(*) FROM user_feedback) AS total_rows
    ), inserted AS (
      INSERT INTO user_feedback (user_id, category, body, ip_hash, page_path, user_agent)
      SELECT ${profileId}::uuid, ${category}, ${body}, ${ipHash}, ${pagePath}, ${userAgent}
      FROM usage
      WHERE usage.total_rows < ${MAX_FEEDBACK_TOTAL}
        AND ${senderCeiling}
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM inserted) AS inserted
    FROM usage
  `)) as unknown as { inserted: boolean }[];

  if (!rows[0]?.inserted) {
    return {
      ok: false,
      errorKey: profileId
        ? 'settings.feedbackErrorLimitReached'
        : 'settings.feedbackErrorAnonLimitReached',
    };
  }

  return { ok: true };
}
