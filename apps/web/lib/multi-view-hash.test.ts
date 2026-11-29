import { describe, expect, it } from 'vitest';
import {
  buildMultiViewShareUrl,
  decodeMvHash,
  encodeMvHash,
  type MvHashItem,
} from './multi-view-hash';
import { SECONDARY_LIMIT } from './multi-view';

/**
 * Failure modes & expected outcomes for the `#mv=` client-side multiview hash codec:
 * 1. Malformed tokens, arbitrary URLs, XSS payloads, oversized hashes (>600 chars),
 *    or Twitch reserved paths must return `null` so untrusted fragments never reach embeds.
 * 2. Selection cap must strictly enforce `SECONDARY_LIMIT` (8), dropping overflow items.
 * 3. Duplicates for the same kind+target collapse while preserving order, whereas a stream
 *    and chat tile for the same broadcast remain distinct.
 * 4. Valid YouTube (`y:`/`cy:`), Twitch live (`t:`/`ct:`), and Twitch VOD (`tv:`) tokens
 *    round-trip cleanly and build share URLs without `?mv=` query params (zero CDN fragmentation).
 */
describe('multi-view-hash codec', () => {
  it('round-trips YouTube stream, Twitch live, Twitch VOD, and chat tiles', () => {
    const items: MvHashItem[] = [
      { kind: 'stream', link: { platform: 'youtube', videoId: 'dQw4w9WgXcQ' } },
      { kind: 'stream', link: { platform: 'twitch', channel: 'kaga_sumire' } },
      { kind: 'stream', link: { platform: 'twitch', video: '2233445566' } },
      { kind: 'chat', link: { platform: 'youtube', videoId: 'dQw4w9WgXcQ' } },
      { kind: 'chat', link: { platform: 'twitch', channel: 'kaga_sumire' } },
    ];
    const encoded = encodeMvHash(items);
    expect(encoded).toBe('y:dQw4w9WgXcQ,t:kaga_sumire,tv:2233445566,cy:dQw4w9WgXcQ,ct:kaga_sumire');
    expect(decodeMvHash(`#mv=${encoded}`)).toEqual(items);
  });

  it('rejects malformed tokens, XSS payloads, Twitch reserved routes, and oversized hashes', () => {
    expect(decodeMvHash('')).toBeNull();
    expect(decodeMvHash('#other=1')).toBeNull();
    expect(decodeMvHash('#mv=')).toBeNull();
    expect(decodeMvHash('#mv=y:short')).toBeNull();
    expect(decodeMvHash('#mv=y:javascript:alert(1)')).toBeNull();
    expect(decodeMvHash('#mv=t:directory')).toBeNull();
    expect(decodeMvHash('#mv=t:settings')).toBeNull();
    expect(decodeMvHash('#mv=t:bad-dash')).toBeNull();
    expect(decodeMvHash('#mv=tv:notanumber')).toBeNull();
    expect(decodeMvHash('#mv=ct:directory')).toBeNull();
    expect(decodeMvHash('#mv=unknown:dQw4w9WgXcQ')).toBeNull();
    expect(decodeMvHash(`#mv=${'y:dQw4w9WgXcQ,'.repeat(60)}`)).toBeNull();
  });

  it('enforces SECONDARY_LIMIT = 8 and deduplicates case-insensitively on Twitch logins', () => {
    const tokens = Array.from({ length: SECONDARY_LIMIT + 4 }, (_, i) =>
      `y:vid${String(i).padStart(8, '0')}`,
    );
    const decoded = decodeMvHash(`#mv=t:Shroud,t:shroud,${tokens.join(',')}`);
    expect(decoded).not.toBeNull();
    expect(decoded).toHaveLength(SECONDARY_LIMIT);
    expect(decoded![0]).toEqual({ kind: 'stream', link: { platform: 'twitch', channel: 'shroud' } });
    expect(decoded![1]).toEqual({ kind: 'stream', link: { platform: 'youtube', videoId: 'vid00000000' } });
  });

  it('extracts mv= alongside other hash parameters and decodes percent-encoding safely', () => {
    expect(decodeMvHash('#foo=1&mv=y%3AdQw4w9WgXcQ%2Ct%3Ahanabusa_lisa&bar=2')).toEqual([
      { kind: 'stream', link: { platform: 'youtube', videoId: 'dQw4w9WgXcQ' } },
      { kind: 'stream', link: { platform: 'twitch', channel: 'hanabusa_lisa' } },
    ]);
    expect(decodeMvHash('#mv=%E0%A4%A')).toBeNull();
  });

  it('builds a clean shareable watch URL with #mv= and strips ?mv= query param', () => {
    const url = buildMultiViewShareUrl(
      'https://www.vspodex.app/watch/youtube/AAAAAAAAAAA?mv=legacy-event&t=45',
      [
        { kind: 'stream', link: { platform: 'youtube', videoId: 'dQw4w9WgXcQ' } },
        { kind: 'stream', link: { platform: 'twitch', channel: 'kaga_sumire' } },
      ],
    );
    expect(url).toBe('https://www.vspodex.app/watch/youtube/AAAAAAAAAAA#mv=y:dQw4w9WgXcQ,t:kaga_sumire');
  });
});
