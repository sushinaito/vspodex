import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { linkifyHttpUrls } from './http-urls';

describe('linkifyHttpUrls', () => {
  it('wraps http(s) URLs as new-tab nofollow anchors', () => {
    const html = renderToStaticMarkup(
      <>{linkifyHttpUrls('グッズ：https://store.vspo.jp/products/aizawaema-ani5th です', 'link')}</>,
    );
    expect(html).toContain('href="https://store.vspo.jp/products/aizawaema-ani5th"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('class="link"');
    expect(html).toContain('グッズ：');
    expect(html).toContain(' です');
  });

  it('does not turn javascript: or protocol-relative text into links', () => {
    const html = renderToStaticMarkup(
      <>{linkifyHttpUrls('javascript:alert(1) and //evil.example/x', 'link')}</>,
    );
    expect(html).toBe('javascript:alert(1) and //evil.example/x');
    expect(html).not.toContain('<a');
  });
});
