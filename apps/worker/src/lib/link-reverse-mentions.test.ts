import { describe, expect, it, vi } from 'vitest';
import { hasRosterFooterPattern } from '@tsukimi/db';
import {
  planReverseMentionPairs,
  linkReverseMentions,
  loadHostTokens,
  resetReverseMentionDigest,
  tokenMatches,
  reverseMentionPairKey,
  reverseMentionRowsToDelete,
  type HostTokens,
} from './link-reverse-mentions';

function tokens(
  rows: Array<{ channelId: string; slug: string; chipTokens: string[] }>,
): Map<string, HostTokens> {
  const m = new Map<string, HostTokens>();
  for (const r of rows) {
    m.set(r.channelId, {
      channelId: r.channelId,
      slug: r.slug,
      displayName: r.slug,
      chipTokens: r.chipTokens.map((t) => t.toLowerCase()),
    });
  }
  return m;
}

// Modeled on the real LVG roster — these are the chip tokens that actually
// land in `tokensByChannel` for the four Lupinus Virtual Games members and
// one unrelated channel. Slug + alias + handle, all lowercased.
const LVG_ROSTER = tokens([
  {
    channelId: 'ch-toto',
    slug: 'kogara-toto',
    chipTokens: ['kogara-toto', '小雀とと', 'toto_kogara'],
  },
  {
    channelId: 'ch-nazuna',
    slug: 'kaga-nazuna',
    chipTokens: ['kaga-nazuna', '花芽なずな', 'nazuna_kaga', 'nazunakaga'],
  },
  {
    channelId: 'ch-sumire',
    slug: 'kaga-sumire',
    chipTokens: ['kaga-sumire', '花芽すみれ', 'sumire_kaga'],
  },
  {
    channelId: 'ch-uruha',
    slug: 'ichinose-uruha',
    chipTokens: ['ichinose-uruha', '一ノ瀬うるは', 'uruha_ichinose'],
  },
  {
    channelId: 'ch-unrelated',
    slug: 'unrelated-talent',
    chipTokens: ['unrelated-talent', '無関係'],
  },
]);

// Trimmed copy of Toto's real LVG-footer block (NvcMDhGiNPo, 2026-05-28).
// Reproduces the exact pattern the linker was misclassifying.
const TOTO_LVG_FOOTER = `
@Kaogei

はじめまして✨ぶいすぽっ！の小雀ととです☺
ゲームをメインに、歌ったりしながら活動してます！

▷Lupinus Virtual Games
花芽すみれ👾💤
『 https://twitter.com/sumire_kaga 』
花芽なずな🍣
『 https://twitter.com/nazuna_kaga 』
小雀とと🔫🐥
『 https://twitter.com/toto_kogara 』
一ノ瀬うるは🌠
『 https://twitter.com/uruha_ichinose 』
`;

describe('hasRosterFooterPattern', () => {
  it('flags a description with the full LVG roster footer', () => {
    // From Toto's POV — her own tokens (toto_kogara, 小雀とと) are excluded
    // by the sourceChannelId filter, so the count is Sumire + Nazuna +
    // Uruha = 3, hitting the threshold.
    expect(
      hasRosterFooterPattern(TOTO_LVG_FOOTER, 'ch-toto', LVG_ROSTER),
    ).toBe(true);
  });

  it('flags Toto-footer descriptions when scanned from a teammate POV', () => {
    // Same description scanned from Nazuna's POV (e.g. if Nazuna ever
    // copy-pasted the same footer into her own description). The
    // sourceChannelId filter now excludes Nazuna's tokens, so the count
    // is Sumire + Toto + Uruha = 3 — still ≥ threshold.
    expect(
      hasRosterFooterPattern(TOTO_LVG_FOOTER, 'ch-nazuna', LVG_ROSTER),
    ).toBe(true);
  });

  it('does NOT flag a 2-person collab mention', () => {
    // Real 2-person collab style — partner named once in the description.
    // Below the ≥3 threshold; the linker should keep matching the full
    // haystack in this case.
    const desc = '今日は花芽なずなさんとAPEXコラボ！詳細は概要欄に。';
    expect(hasRosterFooterPattern(desc, 'ch-toto', LVG_ROSTER)).toBe(false);
  });

  it('does NOT flag a solo description with no roster mentions', () => {
    const desc = '今日はソロ配信で雀魂をやります！コメント待ってます。';
    expect(hasRosterFooterPattern(desc, 'ch-nazuna', LVG_ROSTER)).toBe(false);
  });

  it('does NOT count the source channel toward the threshold', () => {
    // Description mentions ONLY the source's own tokens 3× — the host
    // listing their own handles in a self-intro / link block. Must NOT
    // count toward the roster-footer threshold (otherwise every
    // self-introducing description would trip the gate).
    const desc =
      'はじめまして！小雀ととです。X: @toto_kogara / channel: kogara-toto';
    expect(hasRosterFooterPattern(desc, 'ch-toto', LVG_ROSTER)).toBe(false);
  });

  it('handles empty or whitespace descriptions', () => {
    expect(hasRosterFooterPattern('', 'ch-toto', LVG_ROSTER)).toBe(false);
    expect(hasRosterFooterPattern('   \n\n  ', 'ch-toto', LVG_ROSTER)).toBe(
      false,
    );
  });

  it('flags larger org-wide rosters (4+ talents named)', () => {
    const desc = `
      ぶいすぽメンバー一覧
      花芽すみれ / 花芽なずな / 小雀とと / 一ノ瀬うるは / 無関係
    `;
    // From a host not in this list — all 5 talents count.
    expect(hasRosterFooterPattern(desc, 'ch-other', LVG_ROSTER)).toBe(true);
  });

  it('respects ASCII word boundaries (no false positive on substring)', () => {
    // `tokenMatches` is word-boundary-anchored for ASCII tokens; a slug
    // like `kaga-nazuna` must not match inside a longer word. Verifies
    // the helper inherits that behavior so a sponsor URL or random text
    // can't push the count up.
    const desc = 'kaga-nazunaaaa is not nazuna; alphanazunaomega is not either';
    expect(hasRosterFooterPattern(desc, 'ch-other', LVG_ROSTER)).toBe(false);
  });
});

describe('loadHostTokens', () => {
  it('keeps explicitly curated two-character collab aliases without enabling every short alias', async () => {
    const rows = [
      {
        channelId: 'ch-tsuna',
        slug: 'nekota-tsuna',
        displayName: '猫汰つな / Nekota Tsuna',
        aliases: ['猫汰つな', 'つな'],
        platform: 'youtube',
        platformChannelId: 'UCIjdfjcSaEgdjwbgjxC3ZWg',
        platformHandle: 'tsuna_nekota',
      },
      {
        channelId: 'ch-tsumugi',
        slug: 'tsumugi-kokage',
        displayName: '紡木こかげ',
        aliases: ['紡木こかげ', 'つむ'],
        platform: 'youtube',
        platformChannelId: 'UC-WX1CXssCtCtc2TNIRnJzg',
        platformHandle: 'Kokage_Tsumugi',
      },
      {
        channelId: 'ch-moka',
        slug: 'amayui-moka',
        displayName: '甘結もか',
        aliases: ['甘結もか', 'もか'],
        platform: 'youtube',
        platformChannelId: 'UCZx7EJmZf4U5FHHHJDJLZgA',
        platformHandle: 'Moka_Amayui',
      },
    ];
    const where = vi.fn().mockResolvedValue(rows);
    const leftJoin = vi.fn(() => ({ where }));
    const from = vi.fn(() => ({ leftJoin }));
    const dbi = { select: vi.fn(() => ({ from })) };

    const loaded = await loadHostTokens(dbi as unknown as Parameters<typeof loadHostTokens>[0]);
    const bySlug = new Map(loaded.map((entry) => [entry.slug, entry]));

    expect(bySlug.get('nekota-tsuna')?.chipTokens).toContain('つな');
    expect(bySlug.get('tsumugi-kokage')?.chipTokens).toContain('つむ');
    expect(bySlug.get('amayui-moka')?.chipTokens).not.toContain('もか');

    const title = '【 Apex Legends 】つむつなとサイバーパンクイベントであそぶ！';
    expect(
      bySlug.get('nekota-tsuna')?.chipTokens.some((token) =>
        tokenMatches(title.toLowerCase(), token),
      ),
    ).toBe(true);
    expect(
      bySlug.get('tsumugi-kokage')?.chipTokens.some((token) =>
        tokenMatches(title.toLowerCase(), token),
      ),
    ).toBe(true);
  });
});

describe('reverseMentionRowsToDelete', () => {
  // Two live-ish stream ids and the channels that could have mentioned them.
  const S_A = 'stream-a';
  const CH_B = 'ch-b';
  const CH_C = 'ch-c';

  function row(id: string, streamId: string, matchedChannelId: string) {
    return { id, streamId, matchedChannelId };
  }

  it('retracts a pair that was re-scanned and no longer matches', () => {
    // The roster-footer gate now downgrades ch-b's source to title-only and
    // the title doesn't name the host — the pass re-decided the pair and
    // came up empty, so the stale row must go.
    const evaluated = new Set([reverseMentionPairKey(S_A, CH_B)]);
    const intended = new Set<string>();
    expect(
      reverseMentionRowsToDelete([row('row-1', S_A, CH_B)], evaluated, intended),
    ).toEqual(['row-1']);
  });

  it('keeps a pair that still matches', () => {
    const key = reverseMentionPairKey(S_A, CH_B);
    expect(
      reverseMentionRowsToDelete(
        [row('row-1', S_A, CH_B)],
        new Set([key]),
        new Set([key]),
      ),
    ).toEqual([]);
  });

  it('keeps a row whose source broadcast ended (pair never re-scanned)', () => {
    // The regression this guards: ch-b and ch-a run a 3h collab, ch-b ends
    // 20 minutes early. ch-b's channel is still "live" to the scan because
    // its free-chat placeholder sits at 'scheduled' forever, but no ch-b
    // SOURCE STREAM was concurrent enough to re-scan, so the pair is absent
    // from `evaluated` and the "feat." chip must survive on ch-a's page.
    const evaluated = new Set([reverseMentionPairKey(S_A, CH_C)]);
    const intended = new Set([reverseMentionPairKey(S_A, CH_C)]);
    expect(
      reverseMentionRowsToDelete(
        [row('row-ended', S_A, CH_B), row('row-live', S_A, CH_C)],
        evaluated,
        intended,
      ),
    ).toEqual([]);
  });

  it('deletes nothing when the pass evaluated nothing', () => {
    expect(
      reverseMentionRowsToDelete(
        [row('row-1', S_A, CH_B), row('row-2', S_A, CH_C)],
        new Set<string>(),
        new Set<string>(),
      ),
    ).toEqual([]);
  });

  it('decides each pair on the same stream independently', () => {
    // Both mentioner channels were re-scanned; only ch-c still names the
    // host. Per-pair resolution, not per-stream.
    const evaluated = new Set([
      reverseMentionPairKey(S_A, CH_B),
      reverseMentionPairKey(S_A, CH_C),
    ]);
    const intended = new Set([reverseMentionPairKey(S_A, CH_C)]);
    expect(
      reverseMentionRowsToDelete(
        [row('row-b', S_A, CH_B), row('row-c', S_A, CH_C)],
        evaluated,
        intended,
      ),
    ).toEqual(['row-b']);
  });
});

describe('linkReverseMentions digest skip-guard', () => {
  it('skips the full scan while the candidate digest is unchanged', async () => {
    resetReverseMentionDigest();
    const execute = vi
      .fn()
      // pass 1: probe, then candidate fetch (empty set → <2-row early return)
      .mockResolvedValueOnce([{ digest: 'd1' }])
      .mockResolvedValueOnce([])
      // pass 2: probe returns the same digest — the pass must stop there
      .mockResolvedValueOnce([{ digest: 'd1' }])
      // pass 3: digest moved — candidates are fetched again
      .mockResolvedValueOnce([{ digest: 'd2' }])
      .mockResolvedValueOnce([]);
    const dbi = { execute };

    const first = await linkReverseMentions(dbi as never);
    expect(first.skipped).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(2);

    const second = await linkReverseMentions(dbi as never);
    expect(second).toEqual({
      scanned: 0,
      skipped: true,
      linked: 0,
      unlinked: 0,
      eventsAttached: 0,
    });
    expect(execute).toHaveBeenCalledTimes(3);

    const third = await linkReverseMentions(dbi as never);
    expect(third.skipped).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it('never arms the guard when the probe returns no digest row', async () => {
    resetReverseMentionDigest();
    const execute = vi
      .fn()
      .mockResolvedValueOnce([]) // probe: no row → digest null
      .mockResolvedValueOnce([]) // full pass still runs
      .mockResolvedValueOnce([]) // next probe: still no row
      .mockResolvedValueOnce([]); // full pass runs again — null never matches
    const dbi = { execute };

    await linkReverseMentions(dbi as never);
    await linkReverseMentions(dbi as never);
    expect(execute).toHaveBeenCalledTimes(4);
  });
});

describe('planReverseMentionPairs on back-to-back sessions', () => {
  // The Oct 31 Halloween event: one cast, nine sessions in eleven hours. Every
  // mention below is real; only the streams named in `kept` shared a session.
  const HOUR = 3600;
  const start = 1_793_000_000;
  const stream = (id: string, channelId: string, startHour: number, format: string | null, title = 'solo') => ({
    id, channelId, title, description: null, anchorEpoch: start + startHour * HOUR, format,
  });
  const roster = [...tokens([
    { channelId: 'moka', slug: 'moka', chipTokens: ['もか'] },
    { channelId: 'tsuna', slug: 'tsuna', chipTokens: ['つな'] },
    { channelId: 'saine', slug: 'saine', chipTokens: ['サイネ'] },
    { channelId: 'sena', slug: 'sena', chipTokens: ['セナ'] },
    { channelId: 'hanabi', slug: 'hanabi', chipTokens: ['はなび'] },
  ]).values()];
  const pairs = (plan: ReturnType<typeof planReverseMentionPairs>) => plan.actions.map(a => `${a.source.id}>${a.target.id}`).sort();

  it('links the session the mention belongs to, not the host\'s other streams nearby', () => {
    const plan = planReverseMentionPairs([
      stream('moka-repo', 'moka', 0.33, 'gameplay:R.E.P.O.', 'R.E.P.O. つな先輩と'),
      stream('tsuna-open', 'tsuna', 0, 'other:'),
      stream('tsuna-repo', 'tsuna', 0.33, 'gameplay:R.E.P.O.'),
      stream('tsuna-liar', 'tsuna', 4.33, "gameplay:Liar's Bar"),
    ], roster);
    expect(pairs(plan)).toEqual(['moka-repo>tsuna-repo']);
    expect(plan.intendedPairs.has(reverseMentionPairKey('tsuna-repo', 'moka'))).toBe(true);
    // Re-decided and not intended: the reconcile retracts a row the old sweep wrote.
    for (const wrong of ['tsuna-open', 'tsuna-liar']) {
      const key = reverseMentionPairKey(wrong, 'moka');
      expect(plan.evaluatedPairs.has(key)).toBe(true);
      expect(plan.intendedPairs.has(key)).toBe(false);
    }
  });

  it('does not reach a later session of a different format when the host has no stream of this one', () => {
    const plan = planReverseMentionPairs([
      stream('saine-trpg', 'saine', 2.33, 'collab:', 'TRPG PL：空澄セナ'),
      stream('sena-repo', 'sena', 0.33, 'gameplay:R.E.P.O.'),
      stream('moka-shadow', 'moka', 8.66, 'gameplay:Shadow Corridor', '影廊 応援隊 はなび'),
      stream('hanabi-among', 'hanabi', 9.66, 'gameplay:Among Us'),
    ], roster);
    expect(pairs(plan)).toEqual([]);
  });

  it('keeps a same-format mention across a late start, and both of a host\'s simulcast POVs', () => {
    const plan = planReverseMentionPairs([
      stream('moka-lol', 'moka', 0, 'gameplay:League of Legends', 'LoL w/ つな'),
      stream('tsuna-yt', 'tsuna', 2, 'gameplay:League of Legends'),
      { ...stream('tsuna-tw', 'tsuna', 2, 'gameplay:League of Legends'), anchorEpoch: start + 2 * HOUR + 60 },
    ], roster);
    expect(pairs(plan)).toEqual(['moka-lol>tsuna-tw', 'moka-lol>tsuna-yt']);
  });

  it('keeps a stream\'s own row when the session it names has ended and the host only has a later one', () => {
    const plan = planReverseMentionPairs([
      stream('moka-apex', 'moka', 0, 'gameplay:APEX', 'APEX つな先輩と'),
      stream('tsuna-later', 'tsuna', 4, 'gameplay:Among Us'),
    ], roster);
    expect(pairs(plan)).toEqual([]);
    expect(plan.intendedPairs.has(reverseMentionPairKey('moka-apex', 'tsuna'))).toBe(true);
    expect(plan.intendedPairs.has(reverseMentionPairKey('tsuna-later', 'moka'))).toBe(false);
  });

  it('measures the simulcast allowance between the host\'s broadcasts, not from the mention', () => {
    const lol = (late: number) => planReverseMentionPairs([
      stream('moka-lol', 'moka', 2, 'gameplay:League of Legends', 'LoL w/ つな'),
      stream('tsuna-after', 'tsuna', 4 + late, 'gameplay:League of Legends'),
      stream('tsuna-before', 'tsuna', 0, 'gameplay:League of Legends'),
    ], roster);
    expect(pairs(lol(0))).toEqual(['moka-lol>tsuna-before']);
    expect(pairs(lol(0.1))).toEqual(['moka-lol>tsuna-before']);
    expect(pairs(lol(-0.1))).toEqual(['moka-lol>tsuna-after']);
  });

  it('still links while a stream has no classification yet', () => {
    const plan = planReverseMentionPairs([
      stream('moka-new', 'moka', 0, null, 'つな先輩とコラボ'),
      stream('tsuna-new', 'tsuna', 2, 'gameplay:Among Us'),
    ], roster);
    expect(pairs(plan)).toEqual(['moka-new>tsuna-new']);
  });
});
