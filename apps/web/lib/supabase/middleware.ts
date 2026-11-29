import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { AuthTimeoutError, boundAuthCall, createAuthBudget, registerAuthBudget } from './auth-bound';

/**
 * Middleware-bound Supabase client. The middleware MUST call this and forward
 * the returned response so refreshed auth tokens land in cookies before
 * Server Components read them.
 */
export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  const { budget, fetch } = createAuthBudget();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { fetch },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => {
            supabaseResponse.cookies.set(name, value, options as CookieOptions);
          });
        },
      },
    },
  );

  registerAuthBudget(supabase, budget);

  // Touching auth.getUser() refreshes the session if needed. A stalled or
  // failed refresh is not a verdict: the request proceeds with the cookies it
  // arrived with, and the next render or action refreshes again. The budget
  // bounds the whole refresh, retries included.
  try {
    await boundAuthCall(supabase, () => supabase.auth.getUser());
  } catch (err) {
    if (!(err instanceof AuthTimeoutError)) throw err;
  }

  return supabaseResponse;
}
