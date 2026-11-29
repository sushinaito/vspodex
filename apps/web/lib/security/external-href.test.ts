import { describe, expect, it } from 'vitest';
import { safeExternalHref } from './external-href';

describe('safeExternalHref', () => {
  it('accepts https YouTube and Twitch channel URLs', () => {
    expect(safeExternalHref('https://www.youtube.com/channel/UCabc')).toBe('https://www.youtube.com/channel/UCabc');
    expect(safeExternalHref('https://youtube.com/@handle')).toBe('https://youtube.com/@handle');
    expect(safeExternalHref('https://www.twitch.tv/somebody')).toBe('https://www.twitch.tv/somebody');
    expect(safeExternalHref('https://TWITCH.TV/x')).toBe('https://twitch.tv/x');
  });

  it('rejects anything that is not https on an allowed host', () => {
    expect(safeExternalHref('javascript:alert(1)')).toBeNull();
    expect(safeExternalHref('http://www.youtube.com/channel/UCabc')).toBeNull();
    expect(safeExternalHref('https://evil.example/youtube.com')).toBeNull();
    expect(safeExternalHref('https://www.youtube.com.evil.example/')).toBeNull();
    expect(safeExternalHref('https://user:pw@www.youtube.com/')).toBeNull();
    expect(safeExternalHref('not a url')).toBeNull();
    expect(safeExternalHref('')).toBeNull();
    expect(safeExternalHref(null)).toBeNull();
    expect(safeExternalHref(undefined)).toBeNull();
  });
});
