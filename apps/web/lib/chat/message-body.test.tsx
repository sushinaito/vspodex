import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMessageBody, chatEventHasBody } from './message-body';

const STAMP =
  'https://yt3.ggpht.com/dZDHCl9Z1TurKyBS9iJ2j5lQbm0woYOGPeBQiQAs4zJwZIKRiTdBMlIqsNp8SLDIex1WAgOT0dM=w48-h48-c-k-nd';

describe('ChatMessageBody', () => {
  it('renders custom stamps as images instead of :shortcode: text', () => {
    const html = renderToStaticMarkup(
      <ChatMessageBody
        message=":たいき::たいき::たいき:"
        parts={[
          { k: 'e', alt: 'たいき', url: STAMP },
          { k: 'e', alt: 'たいき', url: STAMP },
          { k: 'e', alt: 'たいき', url: STAMP },
        ]}
      />,
    );
    expect(html).toContain(`src="${STAMP}"`);
    expect(html.match(/ts-chat-hl__stamp/g)).toHaveLength(3);
    // Shortcode may appear on title/alt; it must not remain visible text.
    expect(html).not.toContain('>:たいき:');
  });

  it('falls back to the stringified message when no runs were projected', () => {
    const html = renderToStaticMarkup(
      <ChatMessageBody message=":たいき::たいき:" />,
    );
    expect(html).toBe(':たいき::たいき:');
    expect(html).not.toContain('<img');
  });

  it('turns http(s) URLs in fallback text into new-tab links', () => {
    const html = renderToStaticMarkup(
      <ChatMessageBody message="5周年記念グッズ：https://store.vspo.jp/products/aizawaema-ani5th" />,
    );
    expect(html).toContain('href="https://store.vspo.jp/products/aizawaema-ani5th"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('ts-chat-hl__msg-link');
  });

  it('linkifies URLs inside text runs next to stamps', () => {
    const html = renderToStaticMarkup(
      <ChatMessageBody
        message="see https://example.com :たいき:"
        parts={[
          { k: 't', text: 'see https://example.com ' },
          { k: 'e', alt: 'たいき', url: STAMP },
        ]}
      />,
    );
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain(`src="${STAMP}"`);
  });

  it('renders a Super Sticker image ahead of its caption', () => {
    const sticker =
      'https://lh3.googleusercontent.com/acG-SAG7ylVgatVjcqc27fwccRYRGSp7C-uiCRYw4-2_qqcWkbjZ1g6hGy6JPd2ZNHpo5JnyfZrDRPh9VcMy=s80-rp';
    const html = renderToStaticMarkup(
      <ChatMessageBody message="A red rose" stickerUrl={sticker} />,
    );
    expect(html).toContain(`src="${sticker}"`);
    expect(html).toContain('ts-chat-hl__stamp--sticker');
    expect(html).toContain('A red rose');
  });
});

describe('chatEventHasBody', () => {
  it('counts stamp-only and sticker-only rows as expandable', () => {
    expect(chatEventHasBody({ message: null, messageParts: [{ k: 'e', alt: 'たいき', url: STAMP }] })).toBe(true);
    expect(chatEventHasBody({ message: null, stickerUrl: 'https://lh3.googleusercontent.com/x' })).toBe(true);
    expect(chatEventHasBody({ message: null })).toBe(false);
  });
});
