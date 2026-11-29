import { sanitizeNextParam } from '@/lib/security/next-param';

type SearchInput =
  | string
  | URLSearchParams
  | Record<string, string | string[] | undefined>
  | null
  | undefined;

/** `?a=1&b=2` (or '') from a raw search string, URLSearchParams, or a page's `searchParams`. */
export function toSearchString(search: SearchInput): string {
  if (!search) return '';
  if (typeof search === 'string') {
    const bare = search.startsWith('?') ? search.slice(1) : search;
    return bare ? `?${bare}` : '';
  }
  let params: URLSearchParams;
  if (search instanceof URLSearchParams) {
    params = search;
  } else {
    params = new URLSearchParams();
    for (const [key, value] of Object.entries(search)) {
      if (Array.isArray(value)) for (const v of value) params.append(key, v);
      else if (value !== undefined) params.append(key, value);
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

/**
 * `/login` carrying the page to come back to — path, query AND fragment, so a
 * filtered view survives the sign-in round-trip (/category, /channels and
 * news paging keep their filters in the fragment). The target goes through the same
 * `sanitizeNextParam` rule the OAuth callback applies on the way out.
 *
 * Home, /login itself and the auth callback have nowhere better to return to,
 * so they get a bare `/login`.
 */
export function loginHref(path: string, search?: SearchInput, hash?: string): string {
  const fragment = hash && hash !== '#' ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
  const target = sanitizeNextParam(`${path}${toSearchString(search)}${fragment}`);
  if (
    target === '/' ||
    target === '/login' ||
    target.startsWith('/login?') ||
    target.startsWith('/auth/')
  ) {
    return '/login';
  }
  return `/login?next=${encodeURIComponent(target)}`;
}
