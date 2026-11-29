import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { createAuthBudget, registerAuthBudget } from './auth-bound';

/**
 * Server-side Supabase client. Use in Server Components, Route Handlers, and
 * Server Actions. Reads/writes auth cookies via next/headers so the session is
 * available on the server. Auth operations run under one budget per client
 * (`boundAuthCall`): the caller stops waiting at 8 s and the SDK's own refresh
 * retries are refused after that, so a stalled Auth request cannot pin a
 * render or an action for the SDK's 30 s retry window.
 *
 * A cookie write here (a rotated access token) makes Next render the full
 * page tree on a server action's response, outside any action deadline. That
 * tail is inherent to persisting the refresh and is bounded only by the
 * page's own render deadlines.
 */
export async function createSupabaseServerClient() {
  const cookieStore = await cookies();
  const { budget, fetch } = createAuthBudget();
  const client = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { fetch },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => {
              cookieStore.set(name, value, options as CookieOptions);
            });
          } catch {
            // Server Components cannot set cookies; safe to ignore — the
            // middleware refreshes the session on the next request.
          }
        },
      },
    },
  );
  registerAuthBudget(client, budget);
  return client;
}
