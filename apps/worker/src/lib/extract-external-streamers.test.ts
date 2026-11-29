import { describe, expect, it } from 'vitest';
import { extractExternalStreamers } from './extract-external-streamers';

describe('extractExternalStreamers', () => {
  it('extracts a @handle YouTube URL', () => {
    const out = extractExternalStreamers(
      'Collab with https://www.youtube.com/@kkb_yumi today!',
      [],
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      platform: 'youtube',
      platformHandle: 'kkb_yumi',
      platformChannelId: null,
      channelUrl: 'https://www.youtube.com/@kkb_yumi',
    });
  });

  it('extracts a legacy UC channel id', () => {
    const out = extractExternalStreamers(
      'https://www.youtube.com/channel/UCAbCdEfGhIjKlMnOpQrStUv check it out',
      [],
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      platform: 'youtube',
      platformChannelId: 'UCAbCdEfGhIjKlMnOpQrStUv',
      platformHandle: null,
    });
  });

  it('extracts a Twitch login', () => {
    const out = extractExternalStreamers('https://www.twitch.tv/some_streamer', []);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      platform: 'twitch',
      platformHandle: 'some_streamer',
      channelUrl: 'https://www.twitch.tv/some_streamer',
    });
  });

  it('filters out roster members by handle', () => {
    const out = extractExternalStreamers(
      'feat. https://www.youtube.com/@hinanotachiba7 and https://www.youtube.com/@kkb_yumi',
      [{ handle: 'hinanotachiba7', platform: 'youtube' }],
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.platformHandle).toBe('kkb_yumi');
  });

  it('filters out roster members by legacy UC id', () => {
    const out = extractExternalStreamers(
      'old link: https://www.youtube.com/channel/UCxxxxxxxxxxxxxxxxxxxxxx',
      [{ platformChannelId: 'UCxxxxxxxxxxxxxxxxxxxxxx', platform: 'youtube' }],
    );
    expect(out).toHaveLength(0);
  });

  it('drops twitch.tv/videos/123 and youtube.com/watch boilerplate', () => {
    const out = extractExternalStreamers(
      'archive: https://www.twitch.tv/videos/1234567 watch https://www.youtube.com/watch?v=abc',
      [],
    );
    expect(out).toHaveLength(0);
  });

  it('dedupes repeated mentions of the same handle', () => {
    const out = extractExternalStreamers(
      'youtube.com/@kkb_yumi and https://www.youtube.com/@kkb_yumi again',
      [],
    );
    expect(out).toHaveLength(1);
  });

  it('routes @UCxxx URLs to the channel-id lane so they dedup with /channel/ mentions', () => {
    const out = extractExternalStreamers(
      [
        'first: https://www.youtube.com/@UCAbCdEfGhIjKlMnOpQrStUv',
        'second: https://www.youtube.com/channel/UCAbCdEfGhIjKlMnOpQrStUv',
      ].join('\n'),
      [],
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.platformChannelId).toBe('UCAbCdEfGhIjKlMnOpQrStUv');
    expect(out[0]?.platformHandle).toBeNull();
    expect(out[0]?.channelUrl).toBe(
      'https://www.youtube.com/channel/UCAbCdEfGhIjKlMnOpQrStUv',
    );
  });

  it('handles case-insensitive roster matches', () => {
    const out = extractExternalStreamers(
      'https://www.youtube.com/@Hinanotachiba7',
      [{ handle: 'hinanotachiba7', platform: 'youtube' }],
    );
    expect(out).toHaveLength(0);
  });

  it('strips a leading @ from roster handles when comparing', () => {
    // channel_platform_link stores handles as "@kaga_sumire" — the regex
    // captures the bare "kaga_sumire". Both forms must dedup.
    const out = extractExternalStreamers(
      'https://www.youtube.com/@hanabichoya links to herself',
      [{ handle: '@hanabichoya', platform: 'youtube' }],
    );
    expect(out).toHaveLength(0);
  });

  it('returns multiple distinct candidates', () => {
    const out = extractExternalStreamers(
      [
        'Collab with https://www.youtube.com/@kkb_yumi',
        'feat. https://www.twitch.tv/cooked_chef',
        'host: https://www.youtube.com/channel/UCAbCdEfGhIjKlMnOpQrStUv',
      ].join('\n'),
      [],
    );
    expect(out).toHaveLength(3);
    expect(out.map((e) => e.platform).sort()).toEqual(['twitch', 'youtube', 'youtube']);
  });

  it('returns an empty array for empty input', () => {
    expect(extractExternalStreamers('', [])).toEqual([]);
    expect(extractExternalStreamers('no links here, just text', [])).toEqual([]);
  });

  describe('host sub-account filtering', () => {
    it('drops the host\'s own twitch-archive YouTube channel link', () => {
      // Real-world case from stream 6sFqNQ0tkf8 — Aizawa Ema's description
      // links her twitch archive channel `@AizawaEma_sub`. The exact-match
      // roster filter doesn't see it (her registered handle is `@aizawaema`)
      // so the stem-prefix filter catches it.
      const out = extractExternalStreamers(
        'twitchアーカイブ保管用チャンネル https://www.youtube.com/@AizawaEma_sub',
        [{ handle: 'aizawaema', platform: 'youtube' }],
        { slug: 'aizawa-ema' },
      );
      expect(out).toHaveLength(0);
    });

    it('drops sub-account variants that share the host slug stem', () => {
      // Other observed variants: handles that exactly equal the slug stem
      // (Tachibana Hinano alt), or append a `_2` / `_yt` / `archive` suffix.
      const out = extractExternalStreamers(
        [
          'https://www.youtube.com/@TachibanaHinano',
          'https://www.youtube.com/@TachibanaHinano_archive',
          'https://www.youtube.com/@TachibanaHinanoYt',
        ].join('\n'),
        [{ handle: 'hinanotachiba7', platform: 'youtube' }],
        { slug: 'tachibana-hinano' },
      );
      expect(out).toHaveLength(0);
    });

    it('preserves legitimate collaborators that don\'t share the host stem', () => {
      const out = extractExternalStreamers(
        'feat. https://www.youtube.com/@kkb_yumi and https://www.twitch.tv/some_streamer',
        [{ handle: 'aizawaema', platform: 'youtube' }],
        { slug: 'aizawa-ema' },
      );
      expect(out).toHaveLength(2);
      expect(out.map((e) => e.platformHandle).sort()).toEqual(['kkb_yumi', 'some_streamer']);
    });

    it('ignores stems shorter than the minimum length (avoid false positives)', () => {
      // A 4-char host slug like "naru" must not filter unrelated channels
      // ("naruho", "narukami") since short stems collide too easily. The
      // stem floor (6 chars) protects this — the @kkb_yumi mention passes.
      const out = extractExternalStreamers(
        'feat. https://www.youtube.com/@narusomething',
        [],
        { slug: 'naru' },
      );
      expect(out).toHaveLength(1);
      expect(out[0]?.platformHandle).toBe('narusomething');
    });

    it('matches stems case-insensitively', () => {
      const out = extractExternalStreamers(
        'https://www.youtube.com/@AIZAWAEMA_SUB',
        [],
        { slug: 'Aizawa-Ema' },
      );
      expect(out).toHaveLength(0);
    });

    it('drops the host\'s own Twitch sub-account too', () => {
      // Twitch logins don't get the @ prefix but the same stem logic applies.
      const out = extractExternalStreamers(
        'archive: https://www.twitch.tv/kaminariqpi_vod',
        [{ handle: 'kaminariqpi', platform: 'twitch' }],
        { slug: 'kaminari-qpi' },
      );
      expect(out).toHaveLength(0);
    });

    it('applies the filter even when rosterHandles is empty', () => {
      // Defensive: a roster-cache miss shouldn't let the host's sub-account
      // through. The host context is supplied independently of the roster.
      const out = extractExternalStreamers(
        'https://www.youtube.com/@AizawaEma_sub',
        [],
        { slug: 'aizawa-ema' },
      );
      expect(out).toHaveLength(0);
    });

    it('still emits sub-account links when no host context is supplied', () => {
      // Back-compat: callers that don't pass host context get the existing
      // behaviour (no stem filter). This preserves any call site that hasn't
      // been updated yet.
      const out = extractExternalStreamers(
        'https://www.youtube.com/@AizawaEma_sub',
        [],
      );
      expect(out).toHaveLength(1);
      expect(out[0]?.platformHandle).toBe('aizawaema_sub');
    });

    it('does not filter UC… channel-id mentions by host stem (opaque tokens)', () => {
      // UC ids are opaque — they don't carry the host's name. The only
      // protection there is the roster's channel-id exact match. Passing
      // host context shouldn't change that lane.
      const out = extractExternalStreamers(
        'https://www.youtube.com/channel/UCAbCdEfGhIjKlMnOpQrStUv',
        [],
        { slug: 'aizawa-ema' },
      );
      expect(out).toHaveLength(1);
      expect(out[0]?.platformChannelId).toBe('UCAbCdEfGhIjKlMnOpQrStUv');
    });

    it('honours extraTokens when the slug stem is too short', () => {
      // Short slugs ("naru") drop below the min-length floor, but a longer
      // display-name alias passed via extraTokens can still catch the
      // sub-account.
      const out = extractExternalStreamers(
        'https://www.youtube.com/@narinmikuresub',
        [],
        { slug: 'naru', extraTokens: ['Narin Mikure'] },
      );
      expect(out).toHaveLength(0);
    });
  });

  describe('bare @handle mentions', () => {
    it('captures a single bare @handle at the start of a line', () => {
      // The most common JP collab-list shape — handles laid out at the top
      // of the description before the long boilerplate body.
      const out = extractExternalStreamers('@TokoyamiTowa', []);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        platform: 'youtube',
        platformHandle: 'tokoyamitowa',
        platformChannelId: null,
        channelUrl: 'https://www.youtube.com/@TokoyamiTowa',
      });
    });

    it('captures a column of bare @handles like a Pummel Party collab list', () => {
      // Real-world case from stream 3qHQUX4BcMs / P3jlXsb9Z-Q — the entire
      // collab roster is listed as a bare @handle column at the top of the
      // description. Pre-fix this returned [] (URL form didn't match) and
      // only the LLM-extracted names made it through.
      const out = extractExternalStreamers(
        [
          '@CR_Cpt',
          '@TokoyamiTowa',
          '@uruhaichinose',
          '@kinapoppo',
          '@Arisakaaa',
          '@Francisco_T',
          '@amatsuki_YHch',
        ].join('\n'),
        [],
      );
      expect(out).toHaveLength(7);
      expect(out.map((e) => e.platformHandle).sort()).toEqual(
        [
          'amatsuki_yhch',
          'arisakaaa',
          'cr_cpt',
          'francisco_t',
          'kinapoppo',
          'tokoyamitowa',
          'uruhaichinose',
        ].sort(),
      );
    });

    it('dedupes bare @handle with the URL-form mention of the same talent', () => {
      // A description that has both shapes for the same person — common
      // when the long boilerplate links the full YouTube URL but the collab
      // header also lists the bare handle — should collapse to one row.
      const out = extractExternalStreamers(
        ['@kkb_yumi', 'fav channel: https://www.youtube.com/@kkb_yumi'].join('\n'),
        [],
      );
      expect(out).toHaveLength(1);
      expect(out[0]?.platformHandle).toBe('kkb_yumi');
    });

    it('still applies the roster filter to bare @handles', () => {
      // A roster member who happens to be mentioned as a bare @handle in a
      // collab description must drop out the same way the URL form does.
      const out = extractExternalStreamers(
        ['@kkb_yumi', '@hinanotachiba7'].join('\n'),
        [{ handle: 'hinanotachiba7', platform: 'youtube' }],
      );
      expect(out).toHaveLength(1);
      expect(out[0]?.platformHandle).toBe('kkb_yumi');
    });

    it('still applies the host sub-account stem filter to bare @handles', () => {
      // Aizawa's sub-account mentioned bare instead of as a URL must still
      // drop out via the stem-prefix check.
      const out = extractExternalStreamers(
        '@AizawaEma_sub',
        [{ handle: 'aizawaema', platform: 'youtube' }],
        { slug: 'aizawa-ema' },
      );
      expect(out).toHaveLength(0);
    });

    it('does not capture handles inside email-shaped tokens', () => {
      // Negative lookbehind on `[A-Za-z0-9]` prevents the regex from
      // tail-matching the local part of an email or a mid-word `@` —
      // false positives here would clog the admin review queue.
      const out = extractExternalStreamers(
        ['contact info@neo-porte.jp', 'or alpha@beta_co'].join('\n'),
        [],
      );
      expect(out).toHaveLength(0);
    });

    it('rejects bare @handles shorter than 3 chars', () => {
      // 3-char floor mirrors the URL-form regex. Catches noise like `@a`
      // or `@xy` that could legitimately appear in body text.
      const out = extractExternalStreamers(['@a', '@xy', '@abc'].join('\n'), []);
      expect(out).toHaveLength(1);
      expect(out[0]?.platformHandle).toBe('abc');
    });

    it('does not re-capture a dotted URL handle as a truncated bare mention', () => {
      // Regression: the bare-@ lane rescans the raw text, and `/` passes its
      // negative lookbehind, so it used to fire again on the `/@` inside a
      // URL the handle lane had already matched. Its charset excludes `.`,
      // so `@kkb.yumi` came back truncated to `kkb` — a different dedup key,
      // hence BOTH rows survived. The phantom `kkb` then upserts on
      // lower(platform_handle) and can collide with a pre-existing approved
      // external streamer, chipping a real person onto an unrelated stream.
      const out = extractExternalStreamers('https://www.youtube.com/@kkb.yumi', []);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        platform: 'youtube',
        platformHandle: 'kkb.yumi',
        platformChannelId: null,
        channelUrl: 'https://www.youtube.com/@kkb.yumi',
      });
    });

    it('still captures a genuinely bare handle sitting next to a dotted URL handle', () => {
      // The consumed-range guard must only suppress the `@` that lives INSIDE
      // a URL match — a bare mention elsewhere in the same description is
      // still a real candidate.
      const out = extractExternalStreamers(
        ['collab: https://www.youtube.com/@kkb.yumi', 'and @TokoyamiTowa'].join('\n'),
        [],
      );
      expect(out.map((e) => e.platformHandle).sort()).toEqual(['kkb.yumi', 'tokoyamitowa']);
    });

    it('does not extend the capture across trailing punctuation', () => {
      // Common to see `@Foo, @Bar.` in prose. The `\b` anchor + tight
      // charset must stop the capture before the punctuation so the row
      // resolves cleanly downstream.
      const out = extractExternalStreamers('cheers to @Foo_bar, and @Baz.', []);
      expect(out.map((e) => e.platformHandle).sort()).toEqual(['baz', 'foo_bar']);
    });

    it('captures a bare dotted handle in full instead of its truncated prefix', () => {
      // Real participant lists (CjgJ9kDFXe4, bNESWnuV3So) write dotted YouTube
      // handles bare. The truncated `qualiaquch` / `moshu` upserted as separate
      // identities and, for Moshu, resolved to an unrelated account.
      const out = extractExternalStreamers(['@qualiaquch.5487', '@moshu.o さん'].join('\n'), []);
      expect(out.map((e) => e.platformHandle).sort()).toEqual(['moshu.o', 'qualiaquch.5487']);
      expect(out.find((e) => e.platformHandle === 'qualiaquch.5487')?.channelUrl)
        .toBe('https://www.youtube.com/@qualiaquch.5487');
    });

    it('keeps a sentence-final period out of a dotted bare handle', () => {
      const out = extractExternalStreamers('thanks @Foo.bar. see you', []);
      expect(out.map((e) => e.platformHandle)).toEqual(['foo.bar']);
    });

    it('ignores version-shaped tokens rather than capturing or truncating them', () => {
      const out = extractExternalStreamers('patch @v1.0.0 and @v12.3 are out', []);
      expect(out).toEqual([]);
    });

    it('does not read a short email domain as a dotted handle', () => {
      // A local part ending in `_`, `+` or `-` passes the alphanumeric
      // lookbehind; the domain must not become a candidate.
      expect(extractExternalStreamers('Contact: contact_@ab.jp or booking-@x.com or info+@ab.jp', [])).toEqual([]);
      const out = extractExternalStreamers(['ft.@KannaYanagi', 'スー☆さん@miomio9777', '@moshu.o'].join('\n'), []);
      expect(out.map((e) => e.platformHandle).sort()).toEqual(['kannayanagi', 'miomio9777', 'moshu.o']);
    });

    it('decides email context from the local part, not one preceding character', () => {
      expect(extractExternalStreamers('Contact: contact!@ab.jp or booking=@x.com or "contact"@ab.jp', [])).toEqual([]);
      expect(extractExternalStreamers('Contact: "contact team"@ab.jp or "a\\"b"@x.com', [])).toEqual([]);
      // A period ending `ft.` cannot end an unquoted local part; `/` in `w/` is
      // a mention prefix, not an address.
      const out = extractExternalStreamers(['ft.@moshu.o', 'ft.@qualiaquch.5487', 'w/@foo.bar-baz'].join('\n'), []);
      expect(out.map((e) => e.platformHandle)).toEqual(['moshu.o', 'qualiaquch.5487', 'foo.bar-baz']);
    });

    it('ignores prerelease version tokens but keeps dotted, hyphenated handles', () => {
      expect(extractExternalStreamers('patch @v1.0.0-beta and @v1.2.3-rc.1 are out', [])).toEqual([]);
      const out = extractExternalStreamers('with @foo.bar-baz and @qualiaquch.5487', []);
      expect(out.map((e) => e.platformHandle).sort()).toEqual(['foo.bar-baz', 'qualiaquch.5487']);
    });
  });

  describe('credit-section filter', () => {
    it('drops BGM / illustrator / Live2D credits from stream SyzCqAHtbuM', () => {
      // Real description excerpt from stream SyzCqAHtbuM (host 紫宮るな).
      // The 🌙使用させていただいてる素材 block lists BGM providers as
      // /channel/ URLs; 🌙illustrator and 🌙 Live2d credit illustrator and
      // rigger; the bare @sitisaie is an illustrator thanks. Pre-fix all
      // three got chipped as collaborators on the watch page.
      const desc = [
        '今日も配信を観てくれてありがとう!',
        '鬼かわのイラストは七彩@sitisaieさん',
        '',
        '🌙illustrator 西沢5㍉さん',
        '🌙 Live2d 白沢飾音さん',
        '',
        '🌙使用させていただいてる素材',
        'https://www.youtube.com/channel/UCir67pOSMAaswHt5dj47KDA (柊 羽音)',
        'https://www.youtube.com/channel/UCfjca6Z_wpyinTqHdIYJ49Q',
      ].join('\n');
      const out = extractExternalStreamers(desc, []);
      expect(out.map((e) => e.platformChannelId).filter(Boolean)).not.toContain(
        'UCir67pOSMAaswHt5dj47KDA',
      );
      expect(out.map((e) => e.platformChannelId).filter(Boolean)).not.toContain(
        'UCfjca6Z_wpyinTqHdIYJ49Q',
      );
      expect(out.map((e) => e.platformHandle).filter(Boolean)).not.toContain('sitisaie');
    });

    it('drops 【配信画面】/【待機画面】/【ママ】 asset credits but keeps the collab @handles (stream 4_XQSiWrv5w)', () => {
      // Real description shape from stream 4_XQSiWrv5w (host 如月れん). The
      // top two bare @handles ARE the collab (space-separated block, the JP
      // convention); everything under the 【…】 headers is asset credits.
      //
      // Pre-fix, ひよりん*'s bare `youtube.com/channel/UC…` under 【配信画面】
      // was captured and — once an admin approved the external_streamer row —
      // chipped as a collaborator on 90 of れん's streams, on no other host's.
      // No marker covered 配信画面 / 待機画面, and the 【ママ】 bracket form
      // wasn't covered by the colon-anchored /ママ\s*[:：]/ marker either.
      const desc = [
        'サムネははなびが作ってくれたやつ！',
        '',
        '@asumi_sena ',
        '@HanabiChoya ',
        '',
        '【ママ】',
        '東西 様',
        'Youtube',
        'https://www.youtube.com/channel/UCmamaXXXXXXXXXXXXXXXX',
        '',
        '【配信画面】',
        'ひよりん* 様',
        'Twitter',
        'https://twitter.com/hiyoooooorin',
        'Youtube',
        'https://www.youtube.com/channel/UCvcdRSPTHAoJ6r6n4rCNNmg',
        '',
        '【待機画面】',
        '鮭澤鮪 様',
        'https://www.youtube.com/channel/UCtaikiXXXXXXXXXXXXXXX',
      ].join('\n');
      const out = extractExternalStreamers(desc, []);
      const channelIds = out.map((e) => e.platformChannelId).filter(Boolean);
      expect(channelIds).not.toContain('UCvcdRSPTHAoJ6r6n4rCNNmg');
      expect(channelIds).not.toContain('UCmamaXXXXXXXXXXXXXXXX');
      expect(channelIds).not.toContain('UCtaikiXXXXXXXXXXXXXXX');
      // The real collaborators must survive — this description's whole value
      // is those two handles.
      expect(out.map((e) => e.platformHandle).sort()).toEqual([
        'asumi_sena',
        'hanabichoya',
      ]);
    });

    it('keeps a collab handle that merely shares a paragraph with a サムネ credit', () => {
      // Guard on the marker additions above: `配信画面` and friends are
      // matched as whole compounds, and サムネ is deliberately NOT a marker,
      // so the extremely common "thumbnail by X" opener can't suppress the
      // collab block that follows it.
      const out = extractExternalStreamers(
        'サムネははなびが作ってくれたやつ！\n\n@asumi_sena',
        [],
      );
      expect(out.map((e) => e.platformHandle)).toContain('asumi_sena');
    });

    it('still captures co-host links OUTSIDE any credit section', () => {
      // Mixed-shape description: a Collab line at the top, then a credits
      // block lower down. The collab link must survive even though the
      // same description contains credit markers further down.
      const desc = [
        'Collab w/ https://www.youtube.com/@somecoho_st',
        '',
        '🌙使用させていただいてる素材',
        'https://www.youtube.com/channel/UCir67pOSMAaswHt5dj47KDA',
      ].join('\n');
      const out = extractExternalStreamers(desc, []);
      expect(out.map((e) => e.platformHandle).filter(Boolean)).toContain('somecoho_st');
      expect(out.map((e) => e.platformChannelId).filter(Boolean)).not.toContain(
        'UCir67pOSMAaswHt5dj47KDA',
      );
    });

    it('drops BGM-header-paragraph credits from stream Q45zu30b39c', () => {
      // 猫汰つな's description puts a "使用BGM" label on its own paragraph,
      // then "茶葉のぎか 様\nhttps://www.youtube.com/channel/UC…" in the
      // following paragraph. The blank-line cutoff would otherwise hide
      // the header from the lookback; the header-paragraph check rescues
      // it because the marker accounts for the entire trimmed paragraph.
      const desc = [
        '━━━━━━━━━━━━━━━',
        '',
        '',
        '使用BGM',
        '',
        '',
        '茶葉のぎか 様',
        'https://www.youtube.com/channel/UCjxvxP6U-QAmnTLglGBwAFA',
      ].join('\n');
      const out = extractExternalStreamers(desc, []);
      expect(out).toHaveLength(0);
    });

    it('respects a blank line as a paragraph boundary for the lookback', () => {
      // The credit marker is more than one blank line away from the URL —
      // the lookback must clip at the blank line and treat the URL as a
      // collab, not a credit. The header-paragraph rescue above doesn't
      // fire here because `BGM credits go here` is too long for the
      // marker-vs-paragraph-length ratio threshold.
      const desc = [
        'BGM credits go here',
        '',
        '',
        'Collab list:',
        'https://www.youtube.com/@collab_one',
      ].join('\n');
      const out = extractExternalStreamers(desc, []);
      expect(out.map((e) => e.platformHandle)).toContain('collab_one');
    });

    it('drops credit markers within the 250-char ceiling when no blank line splits them', () => {
      // Single-paragraph description with the marker preceding the URL by
      // ~150 chars — within the 250-char ceiling, no blank line in between,
      // so the URL should drop.
      const desc =
        'BGM provided by various creators including some lovely work from the indie scene which is always nice to support: https://www.youtube.com/@bgm_provider';
      const out = extractExternalStreamers(desc, []);
      expect(out).toHaveLength(0);
    });

    it('does not drop a URL at the very start of the text', () => {
      // matchIndex === 0 means no lookback is possible; the URL must pass.
      const out = extractExternalStreamers(
        'https://www.youtube.com/@first_thing in the description',
        [],
      );
      expect(out).toHaveLength(1);
      expect(out[0]?.platformHandle).toBe('first_thing');
    });

    it('matches credit markers case-insensitively for ASCII tokens', () => {
      const desc = 'Music By DJ Friend https://www.youtube.com/@dj_friend';
      const out = extractExternalStreamers(desc, []);
      expect(out).toHaveLength(0);
    });

    it('drops EN "Stream credits" labels + JP mama/papa shorthand (stream rymKBJSbmAc)', () => {
      // Real description from stream rymKBJSbmAc (host Narin Mikure【VSPO! EN】),
      // a SOLO Valorant ranked stream. Pre-fix the regex extractor chipped all
      // six credit handles as external collaborators: ママ/パパ (character
      // designer + Live2D rigger) and the `『 Stream credits 』` block's
      // illustration / animation / Stinger / queue+ending / Chat CSS handles.
      const desc = [
        'time 2 play this game again',
        '',
        'thumbnail art: https://x.com/kyo90kd',
        '',
        'ママ: @necomi_info',
        'パパ: @ShirasawaKazane',
        '',
        '『 Stream credits 』',
        '',
        'Starting screen illustration: @Nemurikomeru',
        'Starting screen animation: @meatokki ',
        'Stinger: @SPP_precompose',
        'In queue + ending screen: @licialurie',
        'Chat CSS: @WonderPenguin',
        'Starting BGM: https://www.youtube.com/watch?v=5_yuS3QxHz4',
      ].join('\n');
      const handles = extractExternalStreamers(desc, []).map((e) => e.platformHandle);
      for (const credit of [
        'necomi_info',
        'shirasawakazane',
        'nemurikomeru',
        'meatokki',
        'spp_precompose',
        'licialurie',
        'wonderpenguin',
      ]) {
        expect(handles).not.toContain(credit);
      }
    });

    it('drops EN mama/papa/OP-song footer credits (stream wNUIh-dsC0g)', () => {
      // Real footer from Juno Umezono【VSPO! EN】 solo streams. The box-drawn
      // credit block uses English `mama:` / `papa:` designer-rigger labels and
      // an `OP song:` composer credit with two handles. Pre-fix neko_pushio,
      // shirasawakazane, fcjpacleb and catnaps16 all got chipped; @8bitfrog
      // (OP/ED animation) was already covered by the `animation` marker.
      const desc = [
        '╭━━━━━━━━━━━━━━━━━━━━━━━━━━━╮ 　',
        'twitter/x: @junoumezono',
        'mama: @neko_pushio',
        'papa: @shirasawakazane',
        'OP song: @fcjpacleb ft. @catnaps16',
        'OP/ED animation: @8bitfrog',
        '╰━ｖ━━━━━━━━━━━━━━━━━━━━━━━━╯',
      ].join('\n');
      const handles = extractExternalStreamers(desc, [], {
        slug: 'juno-umezono',
      }).map((e) => e.platformHandle);
      for (const credit of [
        'neko_pushio',
        'shirasawakazane',
        'fcjpacleb',
        'catnaps16',
        '8bitfrog',
        'junoumezono', // host's own handle
      ]) {
        expect(handles).not.toContain(credit);
      }
    });

    it('drops hiragana いらすと credits (stream shape used by 一ノ瀬うるは / 橘ひなの)', () => {
      // The katakana /イラスト/ marker never matched the hiragana spelling, and
      // hiragana is what these two hosts actually write. That single gap put
      // ~690 asset-provider rows into the review queue in the three months
      // after the credit filter shipped — the largest single source of queue
      // garbage. @CR_Cpt is a genuine co-host and must survive.
      const desc = ['@CR_Cpt', '', 'いらすと(@osashimiiie)', 'thank you!!'].join('\n');
      const handles = extractExternalStreamers(desc, [], { slug: 'ichinose-uruha' }).map(
        (e) => e.platformHandle,
      );
      expect(handles).not.toContain('osashimiiie');
      expect(handles).toContain('cr_cpt');
    });

    it('drops サムネ credits and halfwidth ｲﾗｽﾄ', () => {
      const desc = [
        'すてきなサムネイラストは【@watari_tuna】さんより❕',
        'ｲﾗｽﾄ🎨 @allyIllust',
      ].join('\n');
      const handles = extractExternalStreamers(desc, []).map((e) => e.platformHandle);
      expect(handles).not.toContain('watari_tuna');
      expect(handles).not.toContain('allyillust');
    });

    it('drops colon-anchored production-role credits on cover uploads', () => {
      const desc = [
        '本家様－きゅうくらりん / いよわ feat.可不',
        '',
        'Mix：しんたろ(@SHIN_TALO)様',
        'Movie：らいり(@_Rai28)様',
        '歌つくった：@Atohs_Music 様',
      ].join('\n');
      const handles = extractExternalStreamers(desc, []).map((e) => e.platformHandle);
      for (const credit of ['shin_talo', '_rai28', 'atohs_music']) {
        expect(handles).not.toContain(credit);
      }
    });

    it('keeps participants listed after a credit label that already named its own target', () => {
      // 花芽すみれ's V最協 description: the illustrator credit names an x.com
      // link on its own line, then the match participants follow. A credit
      // label covers the ONE person it names — treating it as suppressing the
      // rest of the paragraph dropped four genuine collaborators.
      const desc = [
        'ｲﾗｽﾄ：https://x.com/tiimukai さんありがとう✨',
        'ごーさん  @go13151',
        '板ザンさん @Itazan_Kuma',
      ].join('\n');
      const handles = extractExternalStreamers(desc, [], { slug: 'kaga-sumire' }).map(
        (e) => e.platformHandle,
      );
      expect(handles).toContain('go13151');
      expect(handles).toContain('itazan_kuma');
    });

    it('keeps suppressing a credited account that is linked again on a later line', () => {
      // The spent rule above is per PERSON. Line 1 names the illustrator by
      // bare @handle; line 2 is the same account as a youtube.com URL. Before
      // the spent rule both were dropped; the rule must not turn the second
      // mention into a "participant".
      const desc = [
        'イラスト：〇〇さん(@aaa_illust)',
        'https://www.youtube.com/@aaa_illust',
        'ごーさん  @go13151',
      ].join('\n');
      const handles = extractExternalStreamers(desc, []).map((e) => e.platformHandle);
      expect(handles).not.toContain('aaa_illust');
      // …while a DIFFERENT account after the spent label is still rescued.
      expect(handles).toContain('go13151');
    });

    it('matches the re-mentioned credit account case-insensitively and across URL shapes', () => {
      const desc = [
        'ｲﾗｽﾄ：https://x.com/TiimuKai さんありがとう✨',
        'https://www.youtube.com/@tiimukai',
        'https://www.twitch.tv/go13151',
      ].join('\n');
      const handles = extractExternalStreamers(desc, []).map((e) => e.platformHandle);
      expect(handles).not.toContain('tiimukai');
      expect(handles).toContain('go13151');
    });

    it('does not treat a 視点 (POV) video link as a 動画： credit', () => {
      // 「〇〇さん視点の動画：<url>」 links a collaborator's recording of the same
      // session — the exact opposite of an editor credit. The label form
      // 「動画：@editor」 on its own line must still be dropped.
      const desc = [
        'ねこさん視点の動画：https://www.youtube.com/@neko_pov',
        '動画：とらさん視点 https://www.youtube.com/@tora_pov',
        '動画：@editor_san',
      ].join('\n');
      const handles = extractExternalStreamers(desc, []).map((e) => e.platformHandle);
      expect(handles).toContain('neko_pov');
      expect(handles).toContain('tora_pov');
      expect(handles).not.toContain('editor_san');
    });

    it('a POV line does not rescue a 動画： credit on the next line', () => {
      const desc = [
        'ねこさん視点の動画：https://www.youtube.com/@neko_pov',
        '動画：@editor_san 様',
      ].join('\n');
      const handles = extractExternalStreamers(desc, []).map((e) => e.platformHandle);
      expect(handles).toContain('neko_pov');
      expect(handles).not.toContain('editor_san');
    });
  });

  describe('legacy /c/ and /user/ patterns', () => {
    it('captures youtube.com/c/<vanity> as a handle candidate', () => {
      const out = extractExternalStreamers(
        'check out https://www.youtube.com/c/SafuWorks for more',
        [],
      );
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        platform: 'youtube',
        platformHandle: 'safuworks',
        platformChannelId: null,
        channelUrl: 'https://www.youtube.com/c/SafuWorks',
      });
    });

    it('captures youtube.com/user/<username> as a handle candidate', () => {
      const out = extractExternalStreamers(
        'old-school link: https://www.youtube.com/user/legacyname',
        [],
      );
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        platform: 'youtube',
        platformHandle: 'legacyname',
        platformChannelId: null,
        channelUrl: 'https://www.youtube.com/user/legacyname',
      });
    });

    it('roster filter still applies to /c/ vanity captures', () => {
      // If the vanity name happens to equal a roster handle (case-insensitive)
      // the row must drop, same as the @handle lane.
      const out = extractExternalStreamers(
        'https://www.youtube.com/c/SafuWorks',
        [{ handle: 'safuworks', platform: 'youtube' }],
      );
      expect(out).toHaveLength(0);
    });

    it('roster filter still applies to /user/ username captures', () => {
      const out = extractExternalStreamers(
        'https://www.youtube.com/user/legacyname',
        [{ handle: 'legacyname', platform: 'youtube' }],
      );
      expect(out).toHaveLength(0);
    });

    it('dedupes /c/ vanity with a matching @handle mention of the same name', () => {
      // Both shapes resolve to the same `youtube:handle:safuworks` key.
      const out = extractExternalStreamers(
        [
          'https://www.youtube.com/c/SafuWorks',
          'https://www.youtube.com/@SafuWorks',
        ].join('\n'),
        [],
      );
      expect(out).toHaveLength(1);
      expect(out[0]?.platformHandle).toBe('safuworks');
    });
  });
});


describe('removed unrelated Kamito account', () => {
  it.each([
    'https://www.youtube.com/@KamitoChannel',
    'https://www.youtube.com/channel/UCupdgQGFa4Rw7mklVk7wwYg',
    'https://www.youtube.com/@UCupdgQGFa4Rw7mklVk7wwYg',
    'https://www.youtube.com/c/KamitoChannel',
    'https://www.youtube.com/user/KamitoChannel',
    '@KamitoChannel',
  ])('does not rediscover %s', (url) => {
    expect(extractExternalStreamers(`Collab with ${url}`, [])).toEqual([]);
  });
  it('keeps the verified YouTube account and unrelated platform handles', () => {
    const out = extractExternalStreamers(
      'Collab with https://www.youtube.com/@-kamitochannel-2486 ' +
      'https://www.youtube.com/channel/UCgYCMluaLpERsyNXlPOvBtA ' +
      'https://www.twitch.tv/kamitochannel', [],
    );
    expect(out).toHaveLength(3);
  });
});
