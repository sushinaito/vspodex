import { describe, expect, it } from 'vitest';
import { accountRenderState, accountViewUser } from './sidebar-account';

describe('accountRenderState', () => {
  it('reserves the box until the cookie read settles', () => {
    expect(
      accountRenderState({ ready: false, signedIn: false, hasProfile: false, profileReady: false }),
    ).toBe('reserve');
  });

  it('shows the login button as soon as the cookie says anonymous', () => {
    // profileReady is still false here — anonymous visitors must not wait for
    // a round-trip they never make.
    expect(
      accountRenderState({ ready: true, signedIn: false, hasProfile: false, profileReady: false }),
    ).toBe('view');
  });

  it('shows the skeleton, never a login flash, while a signed-in profile is in flight', () => {
    expect(
      accountRenderState({ ready: true, signedIn: true, hasProfile: false, profileReady: false }),
    ).toBe('skeleton');
  });

  it('renders the row from a cached profile before the server settles', () => {
    expect(
      accountRenderState({ ready: true, signedIn: true, hasProfile: true, profileReady: false }),
    ).toBe('view');
  });

  it('settles to the view once a signed-in read ends without a profile (the view paints the generic account row)', () => {
    expect(
      accountRenderState({ ready: true, signedIn: true, hasProfile: false, profileReady: true }),
    ).toBe('view');
  });
});

describe('accountViewUser', () => {

  it('paints a generic, non-admin account row for a signed-in identity with no profile', () => {
    // A degraded startup read must never turn a signed-in visitor into a login button.
    expect(accountViewUser(null, true, 'Account')).toEqual({ displayName: 'Account', avatarUrl: null, isAdmin: false });
  });

  it('keeps the login button for anonymous visitors', () => {
    expect(accountViewUser(null, false, 'Account')).toBeNull();
  });
});
