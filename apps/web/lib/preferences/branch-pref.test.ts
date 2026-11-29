import { describe, expect, it } from 'vitest';
import { branchOverrideFor, parseBranchPref } from './branch-pref';

describe('parseBranchPref', () => {
  it('accepts the two branches', () => {
    expect(parseBranchPref('JP')).toBe('JP');
    expect(parseBranchPref('EN')).toBe('EN');
  });

  it('degrades anything else to All rather than filtering on it', () => {
    // A hand-edited or stale cookie must never filter every stream out.
    for (const raw of ['jp', 'ALL', 'all', '', ' JP', 'JP,EN', 'null', undefined, null]) {
      expect(parseBranchPref(raw), String(raw)).toBeNull();
    }
  });
});

describe('branchOverrideFor', () => {
  it('leaves the default view alone so it stays a CDN hit', () => {
    // The property that matters most: no cookie, no rewrite. If this ever
    // returns non-null here, every visitor to the busiest route on the site
    // starts costing a function invocation.
    expect(branchOverrideFor({ pathname: '/', hasExplicitBranch: false, cookie: undefined }))
      .toBeNull();
    expect(branchOverrideFor({ pathname: '/', hasExplicitBranch: false, cookie: '' })).toBeNull();
  });

  it('applies a saved preference to the bare home feed', () => {
    expect(branchOverrideFor({ pathname: '/', hasExplicitBranch: false, cookie: 'JP' }))
      .toBe('jp');
    expect(branchOverrideFor({ pathname: '/', hasExplicitBranch: false, cookie: 'EN' }))
      .toBe('en');
  });

  it('lets an explicit ?branch= win over the saved preference', () => {
    // A shared link has to filter the way its author meant it to.
    expect(branchOverrideFor({ pathname: '/', hasExplicitBranch: true, cookie: 'JP' })).toBeNull();
    expect(branchOverrideFor({ pathname: '/', hasExplicitBranch: true, cookie: 'EN' })).toBeNull();
  });

  it('never touches any route but the home feed', () => {
    for (const pathname of ['/feed', '/channels', '/streams/live', '/watch/x/y']) {
      expect(branchOverrideFor({ pathname, hasExplicitBranch: false, cookie: 'JP' }), pathname)
        .toBeNull();
    }
  });

  it('ignores a junk cookie instead of rewriting onto a dead filter', () => {
    for (const cookie of ['jp', 'ALL', 'KR', '1']) {
      expect(branchOverrideFor({ pathname: '/', hasExplicitBranch: false, cookie }), cookie)
        .toBeNull();
    }
  });
});
