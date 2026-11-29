import type { Metadata } from 'next';
import { Suspense } from 'react';
import { translate } from '@/lib/i18n';
import { getRequestLocale } from '@/lib/i18n-server';
import { LoginForm } from './_login-form';

/**
 * Server shell for /login. The form itself is a client island
 * (`_login-form.tsx`): it needs `useSearchParams` for `?next=` / `?error=`,
 * which would force a CSR bailout on the whole page, so it sits behind a
 * Suspense boundary here and the shell — including the `<title>`, which a
 * client page file cannot export — renders on the server.
 */
export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return { title: translate(locale, 'login.title') };
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
