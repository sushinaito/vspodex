import { describe, expect, it, vi } from 'vitest';
import { fetchClipRss, parseClipRss } from './clip-rss';
import { parseClipDescription } from './clip-license';

/**
 * Trimmed from a REAL response for UCXeBhxKbjgoHBk3FIpAZc1Q (切り抜きだもの),
 * including the exact 許諾番号 formatting YouTube served — note the full-width
 * space before the colon, which is the kind of detail a hand-written fixture
 * would have quietly normalised away.
 */
const REAL_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>切り抜きだもの</title>
 <entry>
  <id>yt:video:2Ls3a-7KqT8</id>
  <yt:videoId>2Ls3a-7KqT8</yt:videoId>
  <yt:channelId>UCXeBhxKbjgoHBk3FIpAZc1Q</yt:channelId>
  <title>味方に喋ってほしくて挨拶回りをするつむお【紡木こかげ&amp;ぶいすぽっ！】#shorts</title>
  <link rel="alternate" href="https://www.youtube.com/shorts/2Ls3a-7KqT8"/>
  <published>2026-07-25T01:00:02+00:00</published>
  <media:group>
   <media:title>味方に喋ってほしくて挨拶回りをするつむお</media:title>
   <media:thumbnail url="https://i3.ytimg.com/vi/2Ls3a-7KqT8/hqdefault.jpg" width="480" height="360"/>
   <media:description>ぶいすぽっ！許諾番号 ：04784

元動画
【VALORANT】ソロコンペ！早くイモータル帰るぞ２
https://youtu.be/JPpVDg4Rgkk

#紡木こかげ #ぶいすぽ</media:description>
  </media:group>
 </entry>
 <entry>
  <id>yt:video:AAAAAAAAAAA</id>
  <yt:videoId>AAAAAAAAAAA</yt:videoId>
  <title>長尺の切り抜き</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=AAAAAAAAAAA"/>
  <published>2026-07-24T10:00:00+00:00</published>
  <media:group>
   <media:title>長尺の切り抜き</media:title>
   <media:thumbnail url="https://i3.ytimg.com/vi/AAAAAAAAAAA/hqdefault.jpg" width="480" height="360"/>
   <media:description>許諾番号: 04784
https://youtu.be/BBBBBBBBBBB</media:description>
  </media:group>
 </entry>
</feed>`;

describe('parseClipRss', () => {
  it('extracts every field the ingest path needs', () => {
    const entries = parseClipRss(REAL_FEED);
    expect(entries).toHaveLength(2);

    const first = entries[0]!;
    expect(first.videoId).toBe('2Ls3a-7KqT8');
    expect(first.title).toBe('味方に喋ってほしくて挨拶回りをするつむお');
    // Feed hosts are i1–i4.ytimg.com; we store i.ytimg.com so CSP img-src can load the card.
    expect(first.thumbnailUrl).toBe('https://i.ytimg.com/vi/2Ls3a-7KqT8/hqdefault.jpg');
    expect(first.publishedAt).toBe('2026-07-25T01:00:02+00:00');
    expect(first.description).toContain('許諾番号');
  });

  it('reads Shorts off the alternate link, so no duration lookup is needed', () => {
    // The whole point: this is a free signal. Without it, a clip ingested
    // while the quota throttle is in 'stop' would have no is_short at all.
    const [short, long] = parseClipRss(REAL_FEED);
    expect(short!.isShortLink).toBe(true);
    expect(long!.isShortLink).toBe(false);
  });

  it('decodes XML entities in titles', () => {
    // YouTube escapes & in titles; leaving it encoded would surface as
    // "紡木こかげ&amp;ぶいすぽっ！" on the card.
    const raw = parseClipRss(REAL_FEED.replace('<media:title>味方に喋ってほしくて挨拶回りをするつむお</media:title>', ''));
    expect(raw[0]!.title).toContain('紡木こかげ&ぶいすぽっ！');
    expect(raw[0]!.title).not.toContain('&amp;');
  });

  it('feeds the licence parser end to end — the reason RSS costs zero quota', () => {
    // This is the load-bearing claim of the whole freshness design: the feed
    // alone carries enough to licence-check AND attribute a clip.
    const entries = parseClipRss(REAL_FEED);
    const parsed = parseClipDescription(entries[0]!.description);
    expect(parsed.licensed).toBe(true);
    expect(parsed.licenseNumber).toBe('04784');
    expect(parsed.sourceVideoId).toBe('JPpVDg4Rgkk');
  });

  it('handles the full-width space YouTube actually emits before the colon', () => {
    // "許諾番号 ：04784" — a normal-looking fixture would use an ASCII colon
    // and never exercise this.
    const parsed = parseClipDescription('ぶいすぽっ！許諾番号 ：04784\nhttps://youtu.be/JPpVDg4Rgkk');
    expect(parsed.licenseNumber).toBe('04784');
  });

  it('skips malformed entries without losing their neighbours', () => {
    const broken = REAL_FEED.replace('<yt:videoId>AAAAAAAAAAA</yt:videoId>', '');
    const entries = parseClipRss(broken);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.videoId).toBe('2Ls3a-7KqT8');
  });

  it('returns an empty list for a feed with no entries', () => {
    expect(parseClipRss('<?xml version="1.0"?><feed></feed>')).toEqual([]);
  });
});

describe('fetchClipRss', () => {
  /** Collects the URLs a run requested, answering every one with an empty feed. */
  function recordingFetch(urls: string[], status = 200): typeof fetch {
    return (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response('<?xml version="1.0"?><feed></feed>', { status });
    }) as unknown as typeof fetch;
  }

  it('leaves the URL alone by default, so the sweep keeps hitting the edge cache', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', recordingFetch(urls));
    try {
      await fetchClipRss('UCxxxxxxxxxxxxxxxxxxxxxx');
      expect(urls).toEqual([
        'https://www.youtube.com/feeds/videos.xml?channel_id=UCxxxxxxxxxxxxxxxxxxxxxx',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bustCache appends a unique parameter so a fresh push misses the 15-minute edge cache', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', recordingFetch(urls));
    try {
      await fetchClipRss('UCxxxxxxxxxxxxxxxxxxxxxx', { bustCache: true });
      await fetchClipRss('UCxxxxxxxxxxxxxxxxxxxxxx', { bustCache: true });

      for (const url of urls) {
        expect(url).toMatch(
          /^https:\/\/www\.youtube\.com\/feeds\/videos\.xml\?channel_id=UCxxxxxxxxxxxxxxxxxxxxxx&_=[a-z0-9]+$/,
        );
      }
      // Two reads of the same channel must not share a cache key either.
      expect(urls[0]).not.toEqual(urls[1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('re-rolls the cache-buster on the retry, so a shed response cannot be replayed', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', recordingFetch(urls, 404));
    try {
      await fetchClipRss('UCxxxxxxxxxxxxxxxxxxxxxx', { bustCache: true, retryDelayMs: 0 });
      expect(urls).toHaveLength(2);
      expect(urls[0]).not.toEqual(urls[1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a per-request timeout when the caller supplies a daemon signal', async () => {
    const fakeFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error('expected a request signal');
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    vi.stubGlobal('fetch', fakeFetch);

    try {
      await expect(
        fetchClipRss('UCxxxxxxxxxxxxxxxxxxxxxx', {
          signal: new AbortController().signal,
          requestTimeoutMs: 10,
          retryDelayMs: 0,
        }),
      ).resolves.toEqual({ entries: null });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
