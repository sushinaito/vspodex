import { describe, expect, it } from 'vitest';
import { loginHref, toSearchString } from './login-href';

describe('toSearchString', () => {
  it('normalises every input shape', () => {
    expect(toSearchString(undefined)).toBe('');
    expect(toSearchString('')).toBe('');
    expect(toSearchString('?')).toBe('');
    expect(toSearchString('?a=1')).toBe('?a=1');
    expect(toSearchString('a=1')).toBe('?a=1');
    expect(toSearchString(new URLSearchParams({ q: 'x y' }))).toBe('?q=x+y');
    expect(toSearchString({ member: ['a', 'b'], page: '2', skip: undefined })).toBe('?member=a&member=b&page=2');
  });
});

describe('loginHref', () => {
  it('carries the path and query as an encoded next', () => {
    expect(loginHref('/history')).toBe('/login?next=%2Fhistory');
    expect(loginHref('/favorites', { member: 'sumire', range: '7d' })).toBe(
      '/login?next=%2Ffavorites%3Fmember%3Dsumire%26range%3D7d',
    );
    expect(loginHref('/watch/youtube/abc', '?t=90')).toBe('/login?next=%2Fwatch%2Fyoutube%2Fabc%3Ft%3D90');
  });

  it('keeps the fragment that holds client-side filters and paging', () => {
    expect(loginHref('/category', '', '#game=apex')).toBe('/login?next=%2Fcategory%23game%3Dapex');
    expect(loginHref('/channels/chat', '?x=1', '#q=sora')).toBe('/login?next=%2Fchannels%2Fchat%3Fx%3D1%23q%3Dsora');
    expect(loginHref('/events', '', '#')).toBe('/login?next=%2Fevents');
  });

  it('drops a next that has nowhere better to go', () => {
    expect(loginHref('/')).toBe('/login');
    expect(loginHref('/login', '?next=/x')).toBe('/login');
    expect(loginHref('/auth/callback', '?code=1')).toBe('/login');
  });

  it('never emits an off-origin next', () => {
    expect(loginHref('//attacker.example')).toBe('/login');
    expect(loginHref('/\\attacker.example')).toBe('/login');
  });
});
