import { expect, it } from 'vitest';
import { POV_LIVE_IDENTITIES } from '@/lib/campaigns/pov-live-identities';
import { isPovIdentityRead } from './pov-read-exempt';

const pov = Object.values(POV_LIVE_IDENTITIES)[0]!;
it('exempts only YouTube snapshot reads of the CR Cup POV identities', () => {
  expect(isPovIdentityRead(`read:${pov}:youtube`)).toBe(true);
  expect(isPovIdentityRead(`read:${pov.toUpperCase().toLowerCase()}:youtube:native-web-d1:spec`)).toBe(true);
  expect(isPovIdentityRead(`read:${pov}:twitch`)).toBe(false);
  expect(isPovIdentityRead(`interest:${pov}:youtube`)).toBe(false);
  expect(isPovIdentityRead(`cup-start:${pov}:youtube`)).toBe(false);
  expect(isPovIdentityRead('read:00000000-0000-4000-8000-000000000000:youtube')).toBe(false);
  expect(isPovIdentityRead('read')).toBe(false);
});
