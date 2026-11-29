// Twitter/X reads `twitter:image` in preference to `og:image`, and the root
// layout sets a site-wide `twitter.images`. Without this route every stream URL
// would fall back to the generic site card on X even though Discord (which
// reads og:image) got the stream-specific one. Re-exporting the sibling
// opengraph-image keeps a single composite implementation.
export { alt, contentType, default, size } from './opengraph-image';
