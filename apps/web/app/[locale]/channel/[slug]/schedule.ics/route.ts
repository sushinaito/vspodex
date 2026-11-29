import { NextResponse } from 'next/server';
import { getChannelBySlug, listChannelUpcomingStreamsForCalendar } from '@/lib/streams/queries';
import { siteUrl } from '@/lib/site-meta';
import { FEED_ID_ORIGIN } from '@/lib/brand';
import { escapeIcalText, formatIcalUtc, joinIcalLines } from '@/lib/ical-fold';

export const revalidate = 3600;
export const runtime = 'nodejs';

// 50 events is the same cap as the human-facing channel page's "scheduled"
// tab — enough to cover a month of activity for the most prolific members
// without bloating the .ics body that calendar clients re-download on
// every poll.
const MAX_EVENTS = 50;
// VTuber stream median duration. iCal requires DTEND for VEVENTs that have
// a DTSTART so clients can render the block correctly; 2 h is the
// internal-data median we've used elsewhere for "unknown duration" fallback.
const DEFAULT_DURATION_MS = 2 * 60 * 60 * 1000;

interface RouteContext {
  params: Promise<{ slug: string }>;
}

/**
 * Per-channel iCalendar feed. Subscribe-by-URL: most calendar clients (Apple
 * Calendar, Google Calendar, Outlook) poll the URL every 1–6 h, which is why
 * we cache for 1 h here — the next scheduled stream won't show up in a
 * subscriber's calendar for at most ~1 h after publish.
 */
export async function GET(_request: Request, ctx: RouteContext): Promise<NextResponse> {
  const { slug } = await ctx.params;
  const channel = await getChannelBySlug(slug);
  if (!channel) {
    // Plain text 404 — calendar clients ignore the body, but a JSON body
    // would mislead any human visiting the URL in a browser.
    return new NextResponse('Not found', { status: 404 });
  }

  const streams = await listChannelUpcomingStreamsForCalendar(channel.id, MAX_EVENTS);
  const now = new Date();
  const dtstamp = formatIcalUtc(now);
  // Existing subscriptions identify events by this namespace. A rebrand must
  // update navigable URLs without turning every event into a duplicate.
  const uidHost = new URL(FEED_ID_ORIGIN).host;

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//VspoDex//${uidHost}//EN`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcalText(channel.displayName)}`,
    `X-WR-CALDESC:${escapeIcalText(`${channel.displayName} — upcoming streams on VspoDex`)}`,
  ];

  for (const s of streams) {
    const watchUrl = siteUrl(`/watch/${s.platform}/${s.platformVideoId}`);
    // `unstable_cache` JSON-serializes Date fields when returning a stale
    // entry, so `scheduledStartAt` can arrive as an ISO string rather than a
    // Date instance. Coerce once before reading `.getTime()` for DTEND.
    const start =
      s.scheduledStartAt instanceof Date ? s.scheduledStartAt : new Date(s.scheduledStartAt);
    const dtstart = formatIcalUtc(start);
    const dtend = formatIcalUtc(new Date(start.getTime() + DEFAULT_DURATION_MS));
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${s.platformVideoId}@${uidHost}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(`DTSTART:${dtstart}`);
    lines.push(`DTEND:${dtend}`);
    lines.push(`SUMMARY:${escapeIcalText(s.title)}`);
    lines.push(`DESCRIPTION:${escapeIcalText(`${channel.displayName} — ${watchUrl}`)}`);
    // URL is a URI-valued property; per RFC 5545 §3.3.13 it isn't TEXT-
    // escaped, but it still needs folding to 75 octets — joinIcalLines
    // handles that uniformly.
    lines.push(`URL:${watchUrl}`);
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');

  const body = joinIcalLines(lines) + '\r\n';

  return new NextResponse(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=7200',
      // Suggest a sensible filename for users who click the .ics URL in a
      // browser instead of subscribing.
      'Content-Disposition': `inline; filename="${slug}-schedule.ics"`,
    },
  });
}
