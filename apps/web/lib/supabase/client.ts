import { createBrowserClient } from '@supabase/ssr';

/**
 * Browser-side Supabase client. Use in Client Components for the OAuth
 * sign-in flow and any client-driven session reads.
 */
export function createSupabaseBrowserClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );
}
