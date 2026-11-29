/**
 * Failure modes verified:
 * 1. Existing bookmarks to `/favorites/live` must 308 redirect to `/favorites`
 *    at the Next config routing layer (zero AccountLayout/session/D1 work).
 * 2. Direct App Router execution of `FavoritesLivePage` must permanently
 *    redirect to `/favorites` without reading session, locale, or database.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Redirect } from 'next/dist/lib/load-custom-routes';
import nextConfig from '../../../../next.config.mjs';
import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server';

describe('retired /favorites/live route', () => {
  it('redirects /favorites/live to /favorites with HTTP 308 in next.config', async () => {
    const redirects = (await nextConfig.redirects!()) as Redirect[];
    const response = await unstable_getResponseFromNextConfig({
      url: 'https://www.vspodex.app/favorites/live',
      nextConfig: { redirects: async () => redirects },
    });
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://www.vspodex.app/favorites');
  });

  it('invokes permanentRedirect("/favorites") on direct page render without touching session or DB', async () => {
    const permanentRedirect = vi.fn((url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });
    vi.doMock('next/navigation', () => ({ permanentRedirect }));
    const { default: FavoritesLivePage } = await import('./page');
    expect(() => FavoritesLivePage()).toThrow('NEXT_REDIRECT:/favorites');
    expect(permanentRedirect).toHaveBeenCalledWith('/favorites');
    vi.doUnmock('next/navigation');
  });
});
