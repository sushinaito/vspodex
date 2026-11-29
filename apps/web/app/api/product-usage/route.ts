import { getDb, sql } from '@tsukimi/db';
import { loadSession } from '@/lib/auth/session';
import { withActionDeadline } from '@/lib/actions/action-deadline';
import { clientIp, consume } from '@/lib/security/rate-limit';
import { isUuid } from '@/lib/utils';
import { usageDay, validFlags } from '@/lib/usage/events';
export const runtime = 'nodejs';
export const maxDuration = 10;
const answer = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
export async function POST(request: Request) {
  const scope = process.env.VERCEL_ENV;
  if (scope !== 'production' && scope !== 'preview') return answer(403);
  if (
    request.headers.get('origin') !== new URL(request.url).origin ||
    request.headers.get('dnt') === '1' ||
    request.headers.get('sec-gpc') === '1'
  )
    return answer(403);
  if (!consume(`product-usage:${clientIp(request)}`, 30, 60_000).allowed) return answer(429);
  if (Number(request.headers.get('content-length')) > 1024) return answer(413);
  try {
    // Bounded streaming read, including requests without Content-Length.
    const reader = request.body?.getReader();
    if (!reader) return answer(400);
    let bytes = 0;
    let raw = '';
    const decoder = new TextDecoder();
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 1024) {
        await reader.cancel();
        return answer(413);
      }
      raw += decoder.decode(part.value, { stream: true });
    }
    const body = JSON.parse(raw + decoder.decode());
    if (
      !body ||
      body.day !== usageDay() ||
      !isUuid(body.visitor) ||
      !validFlags(body.flags) ||
      typeof body.limited !== 'boolean' ||
      (body.account !== null && (typeof body.account !== 'string' || !isUuid(body.account)))
    )
      return answer(400);
    return await withActionDeadline(
      'product-usage',
      async (deadline) => {
        let subject = body.visitor as string;
        if (body.account) {
          const session = await loadSession({ deadline, authErrors: 'throw' });
          if (!session?.profile || session.supabaseUserId !== body.account || session.roles.includes('admin'))
            return answer(403);
          subject = session.profile.id;
        }
        const f = body.flags;
        const rows = await deadline.phase('db:usage', () =>
          getDb().execute<{ accepted: boolean }>(sql`
        select public.record_product_usage(${scope},${body.day}::date,${subject}::uuid,${!!body.account},
          ${f.exposed},${f.attempted},${f.succeeded},${f.failed},${f.engaged},${body.limited}) as accepted`),
        );
        return answer(rows[0]?.accepted ? 204 : 429);
      },
      { deadlineMs: 5000 },
    );
  } catch {
    return answer(503);
  }
}
