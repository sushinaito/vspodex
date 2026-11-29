import { describe, expect, it } from 'vitest';
import { isGenericPlatformAvatarUrl, usablePlatformAvatarUrl } from './avatar';

describe('platform avatar helpers', () => {
  it('rejects Twitch default profile art', () => {
    const url = 'https://static-cdn.jtvnw.net/user-default-pictures-uv/123-profile_image-300x300.png';
    expect(isGenericPlatformAvatarUrl(url)).toBe(true);
    expect(usablePlatformAvatarUrl(url)).toBeNull();
  });

  it('rejects YouTube default profile art', () => {
    const url = 'https://yt3.ggpht.com/e_Vc-qiRBWmj9PaysPGhh9b2bn5YDLs-FhmqDwZTiog6umosQzQEa7phbJwz4eaZsGwzfFze=s800-c-k-c0x00ffffff-no-rj';
    expect(isGenericPlatformAvatarUrl(url)).toBe(true);
    expect(usablePlatformAvatarUrl(url)).toBeNull();
  });

  it('keeps member-specific avatars', () => {
    const url = 'https://vspo.jp/wp-content/uploads/2024/11/sd-moka.webp';
    expect(isGenericPlatformAvatarUrl(url)).toBe(false);
    expect(usablePlatformAvatarUrl(url)).toBe(url);
  });
});
