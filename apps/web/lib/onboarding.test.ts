import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OnboardingSelectionSchema } from './onboarding-input';
import {
  filterOnboardingChannels,
  hasCompletedOnboarding,
  onboardingDestination,
} from './onboarding';

describe('onboarding destination', () => {
  it('opens the following dashboard after a root-origin setup that added follows', () => {
    expect(onboardingDestination('/', 3)).toBe('/favorites');
  });
});

describe('hasCompletedOnboarding', () => {
  it('treats a stored timestamp as already onboarded', () => {
    expect(hasCompletedOnboarding(new Date('2026-09-01T00:00:00Z'))).toBe(true);
  });

  it('treats a missing timestamp as first-run', () => {
    expect(hasCompletedOnboarding(null)).toBe(false);
    expect(hasCompletedOnboarding(undefined)).toBe(false);
  });
});

describe('onboarding server actions', () => {
  const source = readFileSync(
    fileURLToPath(new URL('./actions/onboarding.ts', import.meta.url)),
    'utf8',
  );
  const store = readFileSync(
    fileURLToPath(new URL('./auth/account-settings-store.ts', import.meta.url)),
    'utf8',
  );

  it('rejects a replayed complete action before spending shared IP allowance', () => {
    expect(source).toMatch(/hasCompletedOnboarding\(session\.profile\.onboardedAt\)/);
    expect(source).toMatch(/welcome\.error\.alreadyOnboarded/);
    expect(source.indexOf('hasCompletedOnboarding(session.profile.onboardedAt)')).toBeLessThan(
      source.indexOf('consume(`onboard:'),
    );
  });

  it('claims onboarding atomically before inserting favorites', () => {
    expect(source).toContain('settings.completeOnboarding(');
    const transaction = store.match(/return db\.transaction\([\s\S]*?\n      \}\);/)?.[0];
    expect(transaction).toBeTruthy();
    expect(transaction).toMatch(/isNull\(userProfile\.onboardedAt\)/);
    expect(transaction).toMatch(/\.returning\(\{id:userProfile\.id\}\)/);
    expect(transaction).toMatch(/if\(!rows\[0\]\)return false/);
    expect(transaction?.indexOf('returning({id:userProfile.id})')).toBeLessThan(
      transaction?.indexOf('.insert(userFavorite)') ?? -1,
    );
  });

  it('uses the same first-writer guard when skipping onboarding', () => {
    const skipAction = source.slice(source.indexOf('export async function skipOnboardingAction'));
    expect(skipAction).toContain('getAccountSettingsStore().skipOnboarding(session.profile.id');
    expect(store.slice(store.indexOf('async skipOnboarding'))).toMatch(/isNull\(userProfile\.onboardedAt\)/);
  });
});

describe('onboarding selection', () => {
  it('accepts several followed channels with one of them featured as the oshi', () => {
    const followedChannelIds = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ];

    expect(
      OnboardingSelectionSchema.safeParse({
        followedChannelIds,
        oshiChannelId: followedChannelIds[1],
      }).success,
    ).toBe(true);
  });

  it('rejects a featured oshi that is not also followed', () => {
    expect(
      OnboardingSelectionSchema.safeParse({
        followedChannelIds: ['00000000-0000-4000-8000-000000000001'],
        oshiChannelId: '00000000-0000-4000-8000-000000000002',
      }).success,
    ).toBe(false);
  });
});

describe('onboarding channel search', () => {
  it('finds a channel by a curated nickname', () => {
    const channels = [
      { displayName: '胡桃のあ', slug: 'kurumi-noa', aliases: ['のあちゃん', 'noah'] },
      { displayName: '小森めと', slug: 'komori-meto', aliases: ['met'] },
    ];

    expect(filterOnboardingChannels(channels, 'noah')).toEqual([channels[0]]);
  });

  it('ranks like the header typeahead: prefix hits before mid-word hits', () => {
    const channels = [
      { displayName: '夢野あかり', slug: 'yumeno-akari', aliases: null },
      { displayName: '花芽なずな', slug: 'kaga-nazuna', aliases: ['nazuna'] },
      { displayName: '花芽すみれ', slug: 'kaga-sumire', aliases: ['sumire'] },
    ];

    expect(filterOnboardingChannels(channels, 'ka').map((c) => c.slug)).toEqual([
      'kaga-nazuna',
      'kaga-sumire',
      'yumeno-akari',
    ]);
    expect(filterOnboardingChannels(channels, '  ')).toEqual(channels);
  });
});
