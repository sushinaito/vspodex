import { describe, expect, it } from 'vitest';
import { linkOuts, pageOut, streamOut } from './link-outs';

// Failure modes: a stored reference or page link renders as a link to somewhere
// other than the site it names (a malformed value, another host, a script URL);
// a stream VspoDex plays is linked out instead of opening its watch page; an item
// without either shows an empty link. Expected: exactly one https link per
// stored link-out stream and per official page, on the site's canonical host.
describe('streamOut', () => {
  it('links a TwitCasting caster or movie, a niconico live and a Twitch channel to their own sites', () => {
    expect(streamOut('twitcasting:uruha_ichinose')).toEqual({ href: 'https://twitcasting.tv/uruha_ichinose', site: 'twitcasting' });
    expect(streamOut('twitcasting:c:vspo_test')).toEqual({ href: 'https://twitcasting.tv/c:vspo_test', site: 'twitcasting' });
    expect(streamOut('twitcasting:uruha_ichinose/movie/812345678')).toEqual({ href: 'https://twitcasting.tv/uruha_ichinose/movie/812345678', site: 'twitcasting' });
    expect(streamOut('niconico:lv348123456')).toEqual({ href: 'https://live.nicovideo.jp/watch/lv348123456', site: 'niconico' });
    expect(streamOut('twitch-channel:kagasumire')).toEqual({ href: 'https://www.twitch.tv/kagasumire', site: 'twitch' });
    expect(streamOut('twitch-channel:xqc')).toEqual({ href: 'https://www.twitch.tv/xqc', site: 'twitch' });
  });

  it('gives nothing for a stream VspoDex plays or a malformed reference', () => {
    for (const ref of [
      'youtube:qmNvXrykAJs', 'twitch:2581234567', 'twitcasting:', 'twitcasting:a/b', 'twitcasting:x/movie/', 'twitcasting:x y',
      'niconico:sm9', 'niconico:lv', 'twitch-channel:Kaga/x', 'twitch-channel:javascript:alert(1)', 'other:x', '',
      // Twitch's own pages at a channel-shaped path, already stored or not.
      'twitch-channel:redeem', 'twitch-channel:directory', 'twitch-channel:p',
      'twitch-channel:creatorcamp', 'twitch-channel:following', `twitch-channel:${'a'.repeat(26)}`, 'twitch-channel:_x',
    ]) expect(streamOut(ref), ref).toBeNull();
  });
});

describe('pageOut', () => {
  it('names the official store, event and ticket pages', () => {
    expect(pageOut('https://store.vspo.jp/en/products/x')).toEqual({ href: 'https://store.vspo.jp/en/products/x', site: 'store' });
    expect(pageOut('https://event.vspo.jp/vspo-festival-2025/')).toEqual({ href: 'https://event.vspo.jp/vspo-festival-2025/', site: 'event' });
    expect(pageOut('https://vspo.zaiko.io/e/tachibanahinano-p')).toEqual({ href: 'https://vspo.zaiko.io/e/tachibanahinano-p', site: 'tickets' });
  });

  it('gives nothing for any other host, scheme or a malformed link', () => {
    for (const url of ['https://example.com/x', 'http://event.vspo.jp/x', 'https://user@vspo.zaiko.io/e/x', 'https://event.vspo.jp:8443/x',
      'javascript:alert(1)', 'not a url', '']) expect(pageOut(url), url).toBeNull();
  });
});

describe('linkOuts', () => {
  it('lists the stream link-out, then the official page, and nothing for an item with neither', () => {
    expect(linkOuts({ streamRef: 'niconico:lv348123456', linkUrl: 'https://vspo.zaiko.io/e/x' })).toEqual([
      { href: 'https://live.nicovideo.jp/watch/lv348123456', site: 'niconico' },
      { href: 'https://vspo.zaiko.io/e/x', site: 'tickets' },
    ]);
    expect(linkOuts({ streamRef: 'youtube:qmNvXrykAJs', linkUrl: null })).toEqual([]);
    expect(linkOuts({})).toEqual([]);
  });
});
