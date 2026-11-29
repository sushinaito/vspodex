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
import { unstable_rethrow } from 'next/navigation';
import { getFeedbackStore } from '@/lib/feedback/store';
import { getSession } from '@/lib/auth/session';
import { consume, ipFromHeaders } from '@/lib/security/rate-limit';
import type { TranslationKey } from '@/lib/i18n';
import {
  type FeedbackCategory,
  FEEDBACK_RATE_LIMIT,
  FEEDBACK_RATE_WINDOW_MS,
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

  // A refused write (a database outage, or the D1 cutover's read-only freeze)
  // is answered as an error state: the sidebar dialog renders in the root
  // layout, where a thrown action reaches global-error and replaces the app.
  try {
    return await submit(formData, category, body);
  } catch (error) {
    // Next's own control flow (redirect, notFound) is not a failed submission.
    unstable_rethrow(error);
    // The database code only: drizzle's message carries the query parameters
    // (the visitor's text and sender hash), which must not reach the logs.
    const cause = (error as { cause?: unknown } | null)?.cause ?? error;
    const code = (cause as { code?: unknown } | null)?.code;
    console.error('[feedback] submit failed', { code: typeof code === 'string' ? code : null });
    return { ok: false, errorKey: 'settings.feedbackErrorUnavailable' };
  }
}

async function submit(
  formData: FormData,
  category: FeedbackCategory,
  body: string,
): Promise<SubmitFeedbackResult> {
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

  const inserted = await getFeedbackStore().submit({profileId,category,body,ipHash,pagePath,userAgent});

  if (!inserted) {
    return {
      ok: false,
      errorKey: profileId
        ? 'settings.feedbackErrorLimitReached'
        : 'settings.feedbackErrorAnonLimitReached',
    };
  }

  return { ok: true };
}
