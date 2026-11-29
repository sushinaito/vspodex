import { describe, expect, it } from 'vitest';
import { linkImageFrom, lookupFailure, nextLinkRead, LINK_HEAD_BYTES, LinkStatusError } from './link-image';

const STORE = 'https://store.vspo.jp/en/products/vspo-look-clip-kaigidesu-tee';
const EVENT = 'https://event.vspo.jp/vspo-festival-2025/';
const TICKETS = 'https://vspo.zaiko.io/e/tachibanahinano-p';

// Failure modes: the page names its preview image in any attribute order, with
// HTML entities, over http or protocol-relative; it names an image on another
// host or path (never shown: the page's CSP admits only each site's own image
// host); it has no preview at all. Expected: the store's own image, sized for a
// tile, an event or ticket page's own image, or null.
const STORE_HEAD = `<!doctype html><html><head>
  <meta property="og:url" content="https://store.vspo.jp/en/products/vspo-look-clip-kaigidesu-tee">
  <meta property="og:image" content="http://store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685">
  <meta property="og:image:secure_url" content="https://store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685">
  <meta name="twitter:image" content="https://store.vspo.jp/cdn/shop/files/1_kai_1200x1200_crop_center.png?v=1790576685">
</head>`;
const SIZED = 'https://store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685&width=960';

describe('linkImageFrom', () => {
  it("takes the store page's own preview image, sized for a tile", () => {
    expect(linkImageFrom(STORE_HEAD, STORE)).toBe(SIZED);
  });

  it('reads either attribute order, entities, http and protocol-relative URLs', () => {
    expect(linkImageFrom(`<meta content="//store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685&amp;width=3000" property='og:image'>`, STORE)).toBe(SIZED);
    expect(linkImageFrom('<META NAME="twitter:image" CONTENT="http://store.vspo.jp/cdn/shop/products/a%20b.jpg">', STORE))
      .toBe('https://store.vspo.jp/cdn/shop/products/a%20b.jpg?width=960');
  });

  it('skips an image on another host or path and falls through to the next candidate', () => {
    const head = `<meta property="og:image:secure_url" content="https://cdn.example.com/x.png">
      <meta property="og:image" content="https://store.vspo.jp/cdn/shop/files/ok.png">`;
    expect(linkImageFrom(head, STORE)).toBe('https://store.vspo.jp/cdn/shop/files/ok.png?width=960');
    for (const content of [
      'https://store.vspo.jp/en/products/x',
      'https://store.vspo.jp.evil.example/cdn/shop/files/x.png',
      'https://store.vspo.jp/cdn/shop/files/x".png',
      'data:image/png;base64,AAAA',
      `https://store.vspo.jp/cdn/shop/files/${'a'.repeat(400)}.png`,
    ]) expect(linkImageFrom(`<meta property="og:image" content='${content}'>`, STORE), content).toBeNull();
  });

  it('refuses a path that normalizes outside the CDN, literal or percent-encoded', () => {
    for (const content of [
      'https://store.vspo.jp/cdn/shop/%2e%2e/%2e%2e/account',
      'https://store.vspo.jp/cdn/shop/../../account',
      'https://store.vspo.jp/cdn/shop/files/%2E%2e/x.png',
      'https://store.vspo.jp/cdn/shop/files/.%2E/x.png',
    ]) expect(linkImageFrom(`<meta property="og:image" content="${content}">`, STORE), content).toBeNull();
  });

  it('keeps dots inside a file name, which are not a path segment', () => {
    expect(linkImageFrom('<meta property="og:image" content="https://store.vspo.jp/cdn/shop/files/product..png?v=1">', STORE))
      .toBe('https://store.vspo.jp/cdn/shop/files/product..png?v=1&width=960');
  });

  it('returns null for a page without a preview image', () => {
    expect(linkImageFrom('<html><head><title>VSPO! STORE</title></head>', STORE)).toBeNull();
  });

  // Measured from a Worker on 2026-10-09 (wrangler dev --remote): event.vspo.jp names
  // its own host's /<event>/assets/ image, vspo.zaiko.io an image on media.zaiko.io/zaiko/.
  it("takes an event page's own image and a ticket page's ZAIKO image, unsized", () => {
    expect(linkImageFrom(`<meta property="og:image" content="https://event.vspo.jp/vspo-festival-2025/assets/images/common/ogp.jpg">
      <meta name="twitter:image" content="https://event.vspo.jp/vspo-festival-2025/assets/images/common/ogp.jpg">`, EVENT))
      .toBe('https://event.vspo.jp/vspo-festival-2025/assets/images/common/ogp.jpg');
    expect(linkImageFrom('<meta property="og:image" content="https://event.vspo.jp/SongsCollection-DiR/assets/images/common/ogp_0812.png?v=2">', EVENT))
      .toBe('https://event.vspo.jp/SongsCollection-DiR/assets/images/common/ogp_0812.png');
    expect(linkImageFrom('<meta property="og:image" content="https://media.zaiko.io/zaiko/pf_1/1_4bapudc3tx5k8ob80we2c" />', TICKETS))
      .toBe('https://media.zaiko.io/zaiko/pf_1/1_4bapudc3tx5k8ob80we2c');
    // Like the store's, an http image on the site's own image host is asked for over https.
    expect(linkImageFrom('<meta property="og:image" content="http://media.zaiko.io/zaiko/pf_1/x">', TICKETS)).toBe('https://media.zaiko.io/zaiko/pf_1/x');
  });

  it("takes each page's image only from that page's own image host", () => {
    const zaiko = '<meta property="og:image" content="https://media.zaiko.io/zaiko/pf_1/1_4bapudc3tx5k8ob80we2c">';
    const event = '<meta property="og:image" content="https://event.vspo.jp/vspo-festival-2025/assets/images/common/ogp.jpg">';
    const store = '<meta property="og:image" content="https://store.vspo.jp/cdn/shop/files/1_kai.png">';
    expect(linkImageFrom(zaiko, EVENT)).toBeNull();
    expect(linkImageFrom(store, EVENT)).toBeNull();
    expect(linkImageFrom(event, TICKETS)).toBeNull();
    expect(linkImageFrom(event, STORE)).toBeNull();
    expect(linkImageFrom(zaiko, STORE)).toBeNull();
    expect(linkImageFrom(store, 'https://example.com/x')).toBeNull();
    for (const content of [
      'https://media.zaiko.io/other/pf_1/x',
      'https://media.zaiko.io.evil.example/zaiko/x',
      'https://media.zaiko.io/zaiko/%2e%2e/x',
      'https://media.zaiko.io/zaiko/../x',
    ]) expect(linkImageFrom(`<meta property="og:image" content="${content}">`, TICKETS), content).toBeNull();
    for (const content of [
      'https://event.vspo.jp/x/%2e%2e/y.png',
      'https://event.vspo.jp/x/../y.png',
      'https://event.vspo.jp/x/%2Fy.png',
      'https://event.vspo.jp/',
      `https://event.vspo.jp/${'a'.repeat(400)}.png`,
      'https://event.vspo.jp.evil.example/x.png',
    ]) expect(linkImageFrom(`<meta property="og:image" content="${content}">`, EVENT), content).toBeNull();
  });

  it('only needs the start of the page', () => {
    expect(LINK_HEAD_BYTES).toBeLessThanOrEqual(65_536);
  });
});

// Failure modes: the linked site refuses the Worker (403, 429, 5xx), does not answer
// in time, or the connection fails. Expected: the routine is told which site and why,
// in a fixed vocabulary that never echoes an error message.
describe('lookupFailure', () => {
  it("names the store's status, a timeout or an unreachable store", () => {
    expect(lookupFailure(new LinkStatusError(403), STORE)).toBe('store answered 403');
    expect(lookupFailure(new LinkStatusError(503), STORE)).toBe('store answered 503');
    expect(lookupFailure(new DOMException('The operation was aborted due to timeout', 'TimeoutError'), STORE)).toBe('store timed out');
    expect(lookupFailure(new DOMException('The operation was aborted', 'AbortError'), STORE)).toBe('store timed out');
    expect(lookupFailure(new TypeError('Network connection lost.'), STORE)).toBe('store unreachable');
    // workerd throws a plain Error with this fixed message when the connection drops.
    expect(lookupFailure(new Error('Network connection lost.'), STORE)).toBe('store unreachable');
    expect(lookupFailure(new Error('Network connection lost'), STORE)).toBe('store unreachable');
  });

  it('names the event or ticket site instead of the store for their pages', () => {
    expect(lookupFailure(new LinkStatusError(403), EVENT)).toBe('event site answered 403');
    expect(lookupFailure(new DOMException('timeout', 'TimeoutError'), TICKETS)).toBe('ticket site timed out');
    expect(lookupFailure(new TypeError('Network connection lost.'), TICKETS)).toBe('ticket site unreachable');
    expect(lookupFailure(new Error('boom'), EVENT)).toBe('event site page unreadable');
  });

  it('never repeats an unknown error', () => {
    expect(lookupFailure(new Error('detail https://example.com/?key=1'), STORE)).toBe('store page unreadable');
    expect(lookupFailure('thrown text', STORE)).toBe('store page unreadable');
    expect(lookupFailure({ status: 403 }, STORE)).toBe('store page unreadable');
  });
});

// Failure modes: a re-send that asks the store again right after a refusal, or
// keeps asking a page that always fails. Expected: an hour after the first
// failure, then two and four hours; never after four failures in a row, or
// after the page answered.
describe('nextLinkRead', () => {
  it('doubles the wait after each failure in a row and stops after four', () => {
    const at = '2026-10-09T03:13:00Z';
    expect(nextLinkRead(at, 1)).toBe('2026-10-09T04:13:00Z');
    expect(nextLinkRead(at, 2)).toBe('2026-10-09T05:13:00Z');
    expect(nextLinkRead(at, 3)).toBe('2026-10-09T07:13:00Z');
    expect(nextLinkRead(at, 4)).toBeNull();
    expect(nextLinkRead(at, 99)).toBeNull();
  });

  it('does not ask again once the page answered', () => {
    expect(nextLinkRead('2026-10-09T03:13:00Z', 0)).toBeNull();
  });
});
