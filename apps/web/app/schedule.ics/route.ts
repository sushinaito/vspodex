import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

/**
 * Soft-404 guard for the site-wide `/schedule.ics` path. Without this route
 * the request falls through to the SPA and Next.js answers with the homepage
 * HTML at status 200, which calendar clients treat as a successful
 * subscription returning an empty feed. PR #280 shipped the per-channel
 * `/channel/[slug]/schedule.ics` calendar; the global path was never meant
 * to exist, so return a plain 404 to make that explicit. Calendar clients
 * ignore the body but humans hitting the URL get a clear error.
 */
export function GET(): NextResponse {
  return new NextResponse('Not found', { status: 404 });
}
