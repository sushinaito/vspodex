import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { POST } from './route';

const signOut = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({ auth: { signOut } }),
}));

const request = () => new NextRequest('https://example.test/auth/sign-out', { method: 'POST', headers: { 'accept-language': 'en' } });
beforeEach(() => { signOut.mockReset(); });

it('redirects home once sign-out succeeds', async () => {
  signOut.mockResolvedValue({ error: null });
  const response = await POST(request());
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe('https://example.test/');
});

it.each(['provider error', 'transport failure'])('keeps a %s visible to the viewer', async (failure) => {
  const error = new Error('provider details');
  if (failure === 'provider error') signOut.mockResolvedValue({ error });
  else signOut.mockRejectedValue(error);
  const response = await POST(request());
  expect(response.status).toBe(503);
  expect(response.headers.get('location')).toBeNull();
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toMatch(/choose Sign out again/);
});
