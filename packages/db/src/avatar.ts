const YOUTUBE_DEFAULT_AVATAR_FRAGMENTS = [
  // YouTube's generic user silhouette. Some channels return this from
  // channel thumbnails even though we have better official member art.
  'e_Vc-qiRBWmj9PaysPGhh9b2bn5YDLs-FhmqDwZTiog6umosQzQEa7phbJwz4eaZsGwzfFze',
];

export function isGenericPlatformAvatarUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  if (url.includes('static-cdn.jtvnw.net/user-default-pictures')) return true;
  return YOUTUBE_DEFAULT_AVATAR_FRAGMENTS.some((fragment) => url.includes(fragment));
}

export function usablePlatformAvatarUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return isGenericPlatformAvatarUrl(url) ? null : url;
}
