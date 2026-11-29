import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { AVATAR_HOSTS, isAllowedAvatarChange, isAllowedAvatarUrl } from './avatar-policy';
afterEach(() => vi.unstubAllEnvs());
it('accepts only exact HTTPS image hosts already present in CSP', () => {
  const config = readFileSync(new URL('../next.config.mjs', import.meta.url), 'utf8');
  for (const host of AVATAR_HOSTS) {
    expect(config).toContain(`https://${host}`);
    expect(isAllowedAvatarUrl(`https://${host}/avatar.jpg`)).toBe(true);
  }
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://owned.supabase.co');
  expect(isAllowedAvatarUrl('https://owned.supabase.co/storage/avatar.png')).toBe(true);
  for (const url of ['https://other.supabase.co/a', 'https://cdn.discordapp.com.evil.test/a', 'http://cdn.discordapp.com/a', 'https://user:pass@cdn.discordapp.com/a', 'https://cdn.discordapp.com:444/a', 'not a url']) expect(isAllowedAvatarUrl(url), url).toBe(false);
});
it('allows clearing or preserving a legacy URL but rejects a changed unsupported URL', () => {
  expect(isAllowedAvatarChange(null, 'https://legacy.test/a')).toBe(true);
  expect(isAllowedAvatarChange('https://legacy.test/a', 'https://legacy.test/a')).toBe(true);
  expect(isAllowedAvatarChange('https://legacy.test/b', 'https://legacy.test/a')).toBe(false);
});
