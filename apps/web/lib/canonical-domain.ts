import { CANONICAL_SITE_URL } from './brand';

const LEGACY_HOSTS = new Set([
  'tsubaki-sable.vercel.app',
  'tsubaki-example-projects.vercel.app',
  'tsubaki-git-main-example-projects.vercel.app',
]);

/**
 * Opt in only after the new domain's TLS and Supabase callbacks are ready.
 * Run before locale negotiation and session refresh: old links should never
 * render a second copy of a page or query Auth just to leave the old origin.
 *
 * Callbacks must exchange PKCE codes on the origin holding their verifier.
 * Worker/WebSub APIs, static assets, and in-flight POST/Server Actions also
 * remain on their original host. Preview deployments and localhost stay usable.
 */
export function canonicalDomainRedirect(
  requestUrl: string,
  method: string,
  enabled: boolean,
): string | null {
  if (!enabled || (method !== 'GET' && method !== 'HEAD')) return null;
  const url = new URL(requestUrl);
  if (!LEGACY_HOSTS.has(url.hostname)) return null;
  if (/^\/(?:api|auth|_next)(?:\/|$)/.test(url.pathname)) return null;
  const canonical = new URL(CANONICAL_SITE_URL);
  url.protocol = canonical.protocol;
  url.host = canonical.host;
  url.port = '';
  return url.toString();
}
