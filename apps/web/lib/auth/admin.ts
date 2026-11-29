import { redirect } from 'next/navigation';
import { loginHref } from './login-href';
import { getSession, isAdmin } from './session';

/** Guard each RSC leaf: navigation can render a page without its layout. */
export async function requireAdminPage() {
  const session = await getSession();
  // Signed out: sign in and come back. Signed in without the role: home, so
  // the admin area is not advertised to ordinary accounts.
  if (!session) redirect(loginHref('/admin'));
  if (!isAdmin(session)) redirect('/');
  return session;
}
