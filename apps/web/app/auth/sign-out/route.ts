import { NextResponse, type NextRequest } from 'next/server';
import { DEFAULT_LOCALE, detectLocaleFromHeaders, LOCALE_COOKIE, parseLocale, translate } from '@/lib/i18n';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.signOut();
    if (!error) return NextResponse.redirect(new URL('/', request.url), { status: 303 });
  } catch {
    // An interrupted request cannot confirm whether Supabase removed the session.
  }
  const locale = parseLocale(request.cookies.get(LOCALE_COOKIE)?.value)
    ?? detectLocaleFromHeaders(request.headers) ?? DEFAULT_LOCALE;
  return new NextResponse(translate(locale, 'logout.unconfirmed'), {
    status: 503,
    headers: { 'Cache-Control': 'no-store', 'Retry-After': '5', 'Content-Language': locale },
  });
}
