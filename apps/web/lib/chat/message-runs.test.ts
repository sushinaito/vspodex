import { describe, expect, it } from 'vitest';
import { compactMessageRuns, compactStickerUrl } from './message-runs';

const CUSTOM_24 =
  'https://yt3.ggpht.com/dZDHCl9Z1TurKyBS9iJ2j5lQbm0woYOGPeBQiQAs4zJwZIKRiTdBMlIqsNp8SLDIex1WAgOT0dM=w24-h24-c-k-nd';
const CUSTOM_48 =
  'https://yt3.ggpht.com/dZDHCl9Z1TurKyBS9iJ2j5lQbm0woYOGPeBQiQAs4zJwZIKRiTdBMlIqsNp8SLDIex1WAgOT0dM=w48-h48-c-k-nd';

function customEmoji(label: string, extra: Record<string, unknown> = {}) {
  return {
    emoji: {
      image: {
        thumbnails: [
          { url: CUSTOM_24, width: 24, height: 24 },
          { url: CUSTOM_48, width: 48, height: 48 },
        ],
        accessibility: { accessibilityData: { label } },
      },
      emojiId: 'UCoW8qQy80mKH0RJTKAK-nNA/tMeEaZX-OMLc7OsP9rKQmAY',
      shortcuts: [`:_${label}:`, `:${label}:`],
      searchTerms: [`_${label}`, label],
      isCustomEmoji: true,
      ...extra,
    },
  };
}

describe('compactMessageRuns', () => {
  it('returns null for plain text so the client keeps using `message`', () => {
    expect(compactMessageRuns([{ text: 'thanks for the stream' }])).toBeNull();
  });

  it('returns null for unicode emoji (keep the character, skip gstatic PNGs)', () => {
    expect(
      compactMessageRuns([
        { text: '配信ありがとうございます' },
        {
          emoji: {
            image: {
              thumbnails: [{ url: 'https://fonts.gstatic.com/s/e/notoemoji/15.1/1f604/72.png' }],
              accessibility: { accessibilityData: { label: '😄' } },
            },
            emojiId: '😄',
            shortcuts: [':smile:'],
          },
        },
      ]),
    ).toBeNull();
  });

  it('projects custom stamps as images and unicode as text, picking the 48px thumb', () => {
    expect(
      compactMessageRuns([
        { text: '配信ありがとうございます' },
        {
          emoji: {
            image: {
              thumbnails: [{ url: 'https://fonts.gstatic.com/s/e/notoemoji/15.1/1f604/72.png' }],
              accessibility: { accessibilityData: { label: '😄' } },
            },
            emojiId: '😄',
            shortcuts: [':smile:'],
          },
        },
        { text: 'ソロランクfight！' },
        customEmoji('ふれーふれー'),
        customEmoji('ふれーふれー'),
      ]),
    ).toEqual([
      { k: 't', text: '配信ありがとうございます😄ソロランクfight！' },
      { k: 'e', alt: 'ふれーふれー', url: CUSTOM_48 },
      { k: 'e', alt: 'ふれーふれー', url: CUSTOM_48 },
    ]);
  });

  it('rewrites a 24px-only custom emoji URL to the 48px variant', () => {
    const runs = compactMessageRuns([
      {
        emoji: {
          image: {
            thumbnails: [{ url: CUSTOM_24, width: 24, height: 24 }],
            accessibility: { accessibilityData: { label: 'たいき' } },
          },
          isCustomEmoji: true,
          shortcuts: [':_たいき:', ':たいき:'],
        },
      },
    ]);
    expect(runs).toEqual([{ k: 'e', alt: 'たいき', url: CUSTOM_48 }]);
  });

  it('returns null when every custom emoji URL is blocked so the client uses `message`', () => {
    expect(
      compactMessageRuns([
        {
          emoji: {
            image: {
              thumbnails: [{ url: 'https://evil.example/stamp.png', width: 48 }],
              accessibility: { accessibilityData: { label: 'たいき' } },
            },
            isCustomEmoji: true,
            shortcuts: [':_たいき:', ':たいき:'],
          },
        },
      ]),
    ).toBeNull();
  });

  it('keeps a blocked stamp as :shortcode: text next to a valid stamp image', () => {
    expect(
      compactMessageRuns([
        customEmoji('たいき'),
        {
          emoji: {
            image: {
              thumbnails: [{ url: 'https://evil.example/stamp.png', width: 48 }],
              accessibility: { accessibilityData: { label: 'ng' } },
            },
            isCustomEmoji: true,
            shortcuts: [':_ng:', ':ng:'],
          },
        },
      ]),
    ).toEqual([
      { k: 'e', alt: 'たいき', url: CUSTOM_48 },
      { k: 't', text: ':ng:' },
    ]);
  });

  it('returns null for credentialed or non-https custom-emoji URLs', () => {
    expect(
      compactMessageRuns([
        {
          emoji: {
            image: {
              thumbnails: [
                { url: 'https://user:pass@yt3.ggpht.com/x=w48-h48-c-k-nd', width: 48 },
              ],
              accessibility: { accessibilityData: { label: 'x' } },
            },
            isCustomEmoji: true,
          },
        },
      ]),
    ).toBeNull();
  });

  it('parses a JSON-string payload the way postgres.js sometimes returns jsonb', () => {
    const runs = compactMessageRuns(JSON.stringify([customEmoji('たいき')]));
    expect(runs).toEqual([{ k: 'e', alt: 'たいき', url: CUSTOM_48 }]);
  });

  it('keeps masterchat empty-emojiId shortcuts next to a valid membership stamp', () => {
    // YouTube sometimes ships a run with isCustomEmoji absent and emojiId "".
    // masterchat.stringify() emits shortcuts[last] in that case; dropping the
    // run here would hide that shortcode once sawCustom is true.
    expect(
      compactMessageRuns([
        customEmoji('たいき'),
        {
          emoji: {
            emojiId: '',
            shortcuts: [':smilisageReng_face_with_tear:'],
            isCustomEmoji: undefined,
            image: {
              thumbnails: [
                { url: 'https://www.youtube.com/s/gaming/emoji/828cb648/emoji_u1f972.svg' },
              ],
              accessibility: { accessibilityData: { label: '' } },
            },
          },
        },
      ]),
    ).toEqual([
      { k: 'e', alt: 'たいき', url: CUSTOM_48 },
      { k: 't', text: ':smilisageReng_face_with_tear:' },
    ]);
  });
});

describe('compactStickerUrl', () => {
  it('allows the live Super Sticker CDN', () => {
    expect(
      compactStickerUrl(
        'https://lh3.googleusercontent.com/acG-SAG7ylVgatVjcqc27fwccRYRGSp7C-uiCRYw4-2_qqcWkbjZ1g6hGy6JPd2ZNHpo5JnyfZrDRPh9VcMy=s80-rp',
      ),
    ).toMatch(/^https:\/\/lh3\.googleusercontent\.com\//);
  });

  it('rejects hosts that are not on img-src', () => {
    expect(compactStickerUrl('https://i.ytimg.com/vi/x/hqdefault.jpg')).toBeNull();
    expect(compactStickerUrl('http://lh3.googleusercontent.com/x')).toBeNull();
  });
});
