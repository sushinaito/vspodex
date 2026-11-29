/**
 * Tests for the cleanup-phantom-collabs CLI. The pure `findPhantomRows`
 * helper is exercised directly with fabricated audit rows — the DB
 * wrapper is verified separately by stubbing the `db()` module.
 */
import { describe, expect, it, vi } from 'vitest';

// Stub the worker's DB module BEFORE importing the cleanup CLI so the
// import never tries to open a real Postgres connection. The runtime
// shape is whatever the test needs; nothing in the CLI's import-time
// code path touches the DB.
const executeMock = vi.fn();
const dbStub = { execute: executeMock };
vi.mock('../lib/db', () => ({
  db: () => dbStub,
}));

// Silence the structured log output during tests — the CLI emits a JSON
// line per phantom and a summary at the end. Test output stays readable.
vi.mock('../lib/log', () => ({
  log: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
  sleep: () => Promise.resolve(),
}));

// `runCleanupReverseMentionPhantoms` calls `loadHostTokens`, which uses the
// Drizzle query builder (`dbi.select(...)`) — incompatible with the
// execute-only `dbStub` above. Stub it (and let the real footer-gate /
// token-match helpers run, since those are pure and shared with the live
// linker — their behaviour is what the pure `findEndedReverseMentionPhantoms`
// tests already exercise). `loadHostTokensMock` is set per-test.
const loadHostTokensMock = vi.fn();
vi.mock('../lib/link-reverse-mentions', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../lib/link-reverse-mentions')>();
  return {
    ...actual,
    loadHostTokens: (...args: unknown[]) => loadHostTokensMock(...args),
  };
});

import {
  findPhantomRows,
  findEndedReverseMentionPhantoms,
  runCleanupPhantomCollabs,
  runCleanupReverseMentionPhantoms,
  type AuditRow,
  type ReverseMentionAuditRow,
  type ReverseMentionSourceStream,
} from './cleanup-phantom-collabs';
import type { HostContext } from '../lib/extract-external-streamers';
import type { HostTokens } from '../lib/link-reverse-mentions';

const HOST: HostContext = { slug: 'shinomiya-runa', extraTokens: ['紫宮るな'] };

/**
 * Real-shape description that triggered the original fix: a credits
 * block lists a BGM provider's @-handle under
 * 🌙使用させていただいてる素材, and a co-host URL sits OUTSIDE the
 * credit section. The new extractor drops the BGM handle and keeps the
 * co-host.
 */
const MIXED_DESC = [
  'Collab w/ https://www.youtube.com/@real_cohost today!',
  '',
  '🌙使用させていただいてる素材',
  'BGM ➫ https://www.youtube.com/@bgm_provider',
].join('\n');

describe('findPhantomRows', () => {
  it('flags credit-section captures as phantoms while preserving real co-hosts', () => {
    // Two regex-source rows born from the same stream: the BGM handle
    // (phantom — new filter drops it) and a real co-host URL (legit).
    const rows: AuditRow[] = [
      {
        id: 'row-phantom',
        stream_id: 'stream-1',
        raw_name: 'bgm_provider',
        review_status: 'approved',
        title: 'Just chatting',
        description: MIXED_DESC,
        host: HOST,
      },
      {
        id: 'row-legit',
        stream_id: 'stream-1',
        raw_name: 'real_cohost',
        review_status: 'pending',
        title: 'Just chatting',
        description: MIXED_DESC,
        host: HOST,
      },
    ];

    const phantoms = findPhantomRows(rows);
    expect(phantoms).toContain('row-phantom');
    expect(phantoms).not.toContain('row-legit');
  });

  it('ignores the (now-irrelevant) roster — phantoms whose handle would have been in the roster are still flagged', () => {
    // If we accidentally passed the live roster handles through, a
    // phantom handle that happens to match a current roster member
    // would slip through (the filter would drop it for the
    // roster-exclusion reason, not as a credit-section phantom — but
    // the audit would still need to delete the row). Empty-roster
    // ensures we don't accidentally PROTECT phantoms either.
    //
    // The handle here looks like a credit-section BGM provider AND
    // happens to share a stem the new roster might gain later. The
    // phantom must be flagged regardless.
    const desc = [
      '🌙楽曲提供',
      'BGM by https://www.youtube.com/@hanabichoya',
    ].join('\n');
    const rows: AuditRow[] = [
      {
        id: 'row-roster-collide',
        stream_id: 'stream-music',
        raw_name: 'hanabichoya',
        review_status: 'approved',
        title: 'Music session',
        description: desc,
        host: HOST,
      },
    ];

    const phantoms = findPhantomRows(rows);
    expect(phantoms).toEqual(['row-roster-collide']);
  });

  it('matches case-insensitively on raw_name (extractor preserves caller casing)', () => {
    // The extractor returns the originally-captured token's case in
    // rawName, but the DB row's raw_name lowercase'd by various code
    // paths over the years. Audit must compare normalised forms so a
    // capitalisation drift doesn't cause a false phantom flag.
    const desc = 'Co-host: https://www.youtube.com/@MixedCase';
    const rows: AuditRow[] = [
      {
        id: 'row-case-mismatch',
        stream_id: 'stream-case',
        raw_name: 'mixedcase',
        review_status: 'approved',
        title: 'A stream',
        description: desc,
        host: HOST,
      },
    ];

    const phantoms = findPhantomRows(rows);
    expect(phantoms).toEqual([]);
  });

  it('still classifies phantoms correctly across the URL/handle shapes the new SQL filter admits', () => {
    // The new candidate SQL filter only admits raw_names matching
    // `^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$` — i.e. legacy
    // UC channel ids and handle-shaped tokens. `findPhantomRows`
    // operates on the post-SQL slice, so it only needs to behave well
    // on those shapes. Mixed batch: a UC-form id (phantom, sits in a
    // credits block), a handle-form id (legit co-host), and a different
    // handle-form id (phantom, also in credits block).
    const desc = [
      'Collab w/ https://www.youtube.com/@real_cohost today!',
      '',
      '🌙使用させていただいてる素材',
      'BGM ➫ https://www.youtube.com/@bgm_provider',
      'Live2D ➫ https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv',
    ].join('\n');
    const rows: AuditRow[] = [
      {
        id: 'row-uc-phantom',
        stream_id: 'stream-shapes',
        raw_name: 'UCabcdefghijklmnopqrstuv',
        review_status: 'approved',
        title: 'Stream',
        description: desc,
        host: HOST,
      },
      {
        id: 'row-handle-legit',
        stream_id: 'stream-shapes',
        raw_name: 'real_cohost',
        review_status: 'pending',
        title: 'Stream',
        description: desc,
        host: HOST,
      },
      {
        id: 'row-handle-phantom',
        stream_id: 'stream-shapes',
        raw_name: 'bgm_provider',
        review_status: 'approved',
        title: 'Stream',
        description: desc,
        host: HOST,
      },
    ];

    const phantoms = findPhantomRows(rows);
    expect(phantoms).toContain('row-uc-phantom');
    expect(phantoms).toContain('row-handle-phantom');
    expect(phantoms).not.toContain('row-handle-legit');
  });

  it('applies the host sub-account stem filter retroactively', () => {
    // A regex-source row pointing at the host's own sub-account
    // (born before the sub-account filter shipped) should be flagged
    // for deletion now that the filter is live.
    const desc = 'archive: https://www.youtube.com/@AizawaEma_sub';
    const rows: AuditRow[] = [
      {
        id: 'row-host-sub',
        stream_id: 'stream-ema',
        raw_name: 'aizawaema_sub',
        review_status: 'pending',
        title: 'A stream',
        description: desc,
        host: { slug: 'aizawa-ema' },
      },
    ];

    const phantoms = findPhantomRows(rows);
    expect(phantoms).toEqual(['row-host-sub']);
  });
});

/**
 * Walks a drizzle `sql\`...\`` template's `queryChunks` tree and returns the
 * concatenation of every embedded literal string. Good enough for asserting
 * that a particular WHERE clause / regex literal made it into the
 * statement; doesn't try to reconstruct parameter bindings.
 */
function flattenSqlText(query: unknown): string {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      // StringChunk: { value: string[] }
      if (Array.isArray(obj.value)) {
        for (const v of obj.value) {
          if (typeof v === 'string') out.push(v);
        }
      }
      // SQL: { queryChunks: SQLChunk[] }
      if (Array.isArray(obj.queryChunks)) visit(obj.queryChunks);
    }
  };
  visit(query);
  return out.join('');
}

describe('runCleanupPhantomCollabs', () => {
  it('SELECT carries all four regex-source discriminators (incl. shape regex)', async () => {
    // Guards against the original bug where the candidate filter only had
    // `external_streamer_id IS NOT NULL AND match_score IS NULL`, which
    // admitted ancient LLM-source rows (NULL match_score) with Japanese
    // raw_names that the regex extractor cannot produce, then flagged
    // them as phantoms. The fix layers `confidence = 1` plus a regex
    // shape filter on `raw_name`.
    executeMock.mockReset();
    executeMock.mockResolvedValueOnce([]);

    await runCleanupPhantomCollabs({
      signal: new AbortController().signal,
      dryRun: true,
      limit: null,
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    const selectSql = flattenSqlText(executeMock.mock.calls[0]?.[0]);
    expect(selectSql).toContain('external_streamer_id IS NOT NULL');
    expect(selectSql).toContain('match_score IS NULL');
    expect(selectSql).toContain('confidence = 1');
    // The exact regex literal — must mirror the legacy UC channel-id form
    // and the handle character class shared across all extractor patterns.
    expect(selectSql).toContain(
      "raw_name ~ '^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$'",
    );
    // Presence is not enough: once rows carry `source`, a guard that sits
    // inside the `sc.source IS NULL` fallback is short-circuited past for
    // every stamped row and this DELETE reaches admin-curated roster links
    // (approveAsRosterAction nulls external_streamer_id without clearing
    // `source`). Assert the guards gate the disjunction rather than hide in
    // one arm of it.
    const stampedAt = selectSql.indexOf("sc.source = 'regex'");
    expect(stampedAt).toBeGreaterThanOrEqual(0);
    expect(selectSql.indexOf('external_streamer_id IS NOT NULL')).toBeLessThan(stampedAt);
    expect(
      selectSql.indexOf("raw_name ~ '^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$'"),
    ).toBeLessThan(stampedAt);
  });

  it('honours --dry-run by reporting phantoms without executing any DELETEs', async () => {
    executeMock.mockReset();
    // SELECT (audit) call — returns the candidate rows.
    let callCount = 0;
    executeMock.mockImplementation((query) => {
      callCount += 1;
      // Belt-and-braces: blow up loudly if the cleanup code ever calls
      // execute() a SECOND time under dry-run — that would be a DELETE
      // statement we're explicitly forbidden from issuing.
      if (callCount === 1) {
        return Promise.resolve([
          {
            id: 'phantom-row-id',
            stream_id: 'stream-1',
            raw_name: 'bgm_provider',
            review_status: 'approved',
            title: 'Stream',
            description: MIXED_DESC,
            host_slug: 'shinomiya-runa',
            host_display_name: '紫宮るな',
          },
          {
            id: 'legit-row-id',
            stream_id: 'stream-1',
            raw_name: 'real_cohost',
            review_status: 'pending',
            title: 'Stream',
            description: MIXED_DESC,
            host_slug: 'shinomiya-runa',
            host_display_name: '紫宮るな',
          },
        ]);
      }
      // The query is a SQL helper instance; coerce to string for the
      // assertion message.
      throw new Error(
        `dry-run executed a second statement: ${String(query)}`,
      );
    });

    const summary = await runCleanupPhantomCollabs({
      signal: new AbortController().signal,
      dryRun: true,
      limit: null,
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      total_audited: 2,
      phantoms_found: 1,
      deleted: 0,
      dry_run: true,
      by_review_status: { pending: 0, approved: 1, rejected: 0 },
    });
  });

  it('executes the DELETE batch when not in dry-run mode', async () => {
    executeMock.mockReset();
    // SELECT response.
    executeMock.mockResolvedValueOnce([
      {
        id: 'phantom-row-id',
        stream_id: 'stream-x',
        raw_name: 'bgm_provider',
        review_status: 'rejected',
        title: 'Stream',
        description: MIXED_DESC,
        host_slug: 'shinomiya-runa',
        host_display_name: '紫宮るな',
      },
    ]);
    // DELETE … RETURNING id response — one row deleted.
    executeMock.mockResolvedValueOnce([{ id: 'phantom-row-id' }]);

    const summary = await runCleanupPhantomCollabs({
      signal: new AbortController().signal,
      dryRun: false,
      limit: null,
    });

    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({
      total_audited: 1,
      phantoms_found: 1,
      deleted: 1,
      dry_run: false,
      by_review_status: { pending: 0, approved: 0, rejected: 1 },
    });
  });
});

// ===========================================================================
// Ended-stream reverse-mention phantom pass (`--reverse-mentions`)
// ===========================================================================

/** Same chip-token shape `loadHostTokens` produces, mirrored from the real LVG roster. */
function rmTokens(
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

const RM_ROSTER = rmTokens([
  {
    channelId: 'ch-toto',
    slug: 'kogara-toto',
    chipTokens: ['kogara-toto', '小雀とと', 'toto_kogara'],
  },
  {
    channelId: 'ch-nazuna',
    slug: 'kaga-nazuna',
    chipTokens: ['kaga-nazuna', '花芽なずな', 'nazuna_kaga'],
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
    channelId: 'ch-kokage',
    slug: 'tsumugi-kokage',
    chipTokens: ['tsumugi-kokage', '紡木こかげ', 'kokage_tsumugi'],
  },
]);

// Toto's permanent LVG footer — names Nazuna/Sumire/Uruha in EVERY
// description regardless of co-stream. Trips `hasRosterFooterPattern`.
const TOTO_LVG_FOOTER_DESC = `
今日はDBDソロ配信！

▷Lupinus Virtual Games
花芽すみれ 『 https://twitter.com/sumire_kaga 』
花芽なずな 『 https://twitter.com/nazuna_kaga 』
一ノ瀬うるは 『 https://twitter.com/uruha_ichinose 』
`;

describe('findEndedReverseMentionPhantoms', () => {
  it('deletes the LVG-footer phantom — Toto chipped onto Nazuna solo (footer fires, title silent)', () => {
    // Phantom row on Nazuna's ENDED solo 雀魂 stream chipping Toto. The
    // origin source is Toto's concurrent solo DBD stream whose description
    // carries the LVG footer naming nazuna_kaga. Today's gate downgrades a
    // footer source to title-only; Toto's DBD title doesn't name Nazuna, so
    // the match disappears → phantom → delete.
    const rows: ReverseMentionAuditRow[] = [
      {
        id: 'row-toto-on-nazuna',
        streamId: 'stream-nazuna-mahjong',
        targetChannelId: 'ch-nazuna',
        matchedChannelId: 'ch-toto',
        anchorEpoch: 1000,
      },
    ];
    const sources = new Map<string, ReverseMentionSourceStream[]>([
      [
        'ch-toto',
        [
          {
            channelId: 'ch-toto',
            title: '【DBD】デッドバイデイライト ソロ',
            description: TOTO_LVG_FOOTER_DESC,
            anchorEpoch: 1500, // within ±6h
          },
        ],
      ],
    ]);
    expect(
      findEndedReverseMentionPhantoms(rows, sources, RM_ROSTER),
    ).toEqual(['row-toto-on-nazuna']);
  });

  it('KEEPS a legit reverse-mention whose source TITLE still names the host', () => {
    // 紡木こかげ #ぶいすぽGG style: the mentioner's TITLE itself names the
    // host. Even though the description ALSO carries a roster footer (so the
    // gate goes title-only), the title match survives → live linker would
    // re-write it today → must NOT delete.
    const rows: ReverseMentionAuditRow[] = [
      {
        id: 'row-legit-titlematch',
        streamId: 'stream-host-gg',
        targetChannelId: 'ch-nazuna',
        matchedChannelId: 'ch-kokage',
        anchorEpoch: 2000,
      },
    ];
    const sources = new Map<string, ReverseMentionSourceStream[]>([
      [
        'ch-kokage',
        [
          {
            channelId: 'ch-kokage',
            title: '#ぶいすぽGG 花芽なずな とコラボ！',
            description: TOTO_LVG_FOOTER_DESC, // footer present → title-only gate
            anchorEpoch: 2100,
          },
        ],
      ],
    ]);
    expect(findEndedReverseMentionPhantoms(rows, sources, RM_ROSTER)).toEqual([]);
  });

  it('KEEPS a legit reverse-mention from a non-footer description (full-haystack match)', () => {
    // 2-person collab: mentioner's description names the host once and does
    // NOT trip the footer gate, so the full haystack is matched → keep.
    const rows: ReverseMentionAuditRow[] = [
      {
        id: 'row-legit-desc',
        streamId: 'stream-host-collab',
        targetChannelId: 'ch-nazuna',
        matchedChannelId: 'ch-kokage',
        anchorEpoch: 3000,
      },
    ];
    const sources = new Map<string, ReverseMentionSourceStream[]>([
      [
        'ch-kokage',
        [
          {
            channelId: 'ch-kokage',
            title: 'APEX ランク',
            description: '今日は花芽なずなさんとコラボ！詳細は概要欄。',
            anchorEpoch: 3050,
          },
        ],
      ],
    ]);
    expect(findEndedReverseMentionPhantoms(rows, sources, RM_ROSTER)).toEqual([]);
  });

  it('deletes when the only matching source is OUTSIDE the ±6h window', () => {
    // The mentioner DID name the host with a non-footer description, but on
    // a stream 8h away — outside CO_BROADCAST_WINDOW_SECONDS. The live linker
    // wouldn't pair them, so the row is a phantom.
    const rows: ReverseMentionAuditRow[] = [
      {
        id: 'row-out-of-window',
        streamId: 'stream-host-x',
        targetChannelId: 'ch-nazuna',
        matchedChannelId: 'ch-kokage',
        anchorEpoch: 0,
      },
    ];
    const sources = new Map<string, ReverseMentionSourceStream[]>([
      [
        'ch-kokage',
        [
          {
            channelId: 'ch-kokage',
            title: '花芽なずな とコラボ',
            description: null,
            anchorEpoch: 8 * 3600, // 8h > 6h window
          },
        ],
      ],
    ]);
    expect(
      findEndedReverseMentionPhantoms(rows, sources, RM_ROSTER),
    ).toEqual(['row-out-of-window']);
  });

  it('deletes when the mentioner has no surviving source streams at all', () => {
    const rows: ReverseMentionAuditRow[] = [
      {
        id: 'row-no-source',
        streamId: 'stream-host-y',
        targetChannelId: 'ch-nazuna',
        matchedChannelId: 'ch-toto',
        anchorEpoch: 500,
      },
    ];
    // Empty sources map — mentioner's origin stream was pruned/never present.
    expect(
      findEndedReverseMentionPhantoms(rows, new Map(), RM_ROSTER),
    ).toEqual(['row-no-source']);
  });

  it('deletes when the host channel tokens are gone (deactivated/unapproved)', () => {
    const rows: ReverseMentionAuditRow[] = [
      {
        id: 'row-host-gone',
        streamId: 'stream-host-z',
        targetChannelId: 'ch-deactivated',
        matchedChannelId: 'ch-toto',
        anchorEpoch: 500,
      },
    ];
    const sources = new Map<string, ReverseMentionSourceStream[]>([
      [
        'ch-toto',
        [
          {
            channelId: 'ch-toto',
            title: 'anything',
            description: 'mentions ch-deactivated host somehow',
            anchorEpoch: 500,
          },
        ],
      ],
    ]);
    expect(
      findEndedReverseMentionPhantoms(rows, sources, RM_ROSTER),
    ).toEqual(['row-host-gone']);
  });
});

describe('runCleanupReverseMentionPhantoms', () => {
  it('SELECT carries the reverse-mention signature scoped to ended streams', async () => {
    executeMock.mockReset();
    loadHostTokensMock.mockReset();
    loadHostTokensMock.mockResolvedValue([]);
    // candidate SELECT → empty (no source query, no roster needed).
    executeMock.mockResolvedValue([]);

    await runCleanupReverseMentionPhantoms({
      signal: new AbortController().signal,
      dryRun: true,
      limit: null,
    });

    const selectSql = flattenSqlText(executeMock.mock.calls[0]?.[0]);
    expect(selectSql).toContain("s.status = 'ended'");
    expect(selectSql).toContain('sc.external_streamer_id IS NULL');
    expect(selectSql).toContain('sc.matched_channel_id IS NOT NULL');
    expect(selectSql).toContain('sc.match_score IS NULL');
    expect(selectSql).toContain('sc.confidence = 1');
    expect(selectSql).toContain("sc.review_status = 'approved'");
    expect(selectSql).toContain('sc.raw_name = c.display_name');
    // As in the regex case above: `toContain` alone still passes when these
    // guards sit inside the `sc.source IS NULL` arm, which every stamped row
    // skips. A rejected row keeps source='reverse_mention', so an ungated
    // disjunction would delete the tombstone that makes the rejection stick.
    const stampedAt = selectSql.indexOf("sc.source = 'reverse_mention'");
    expect(stampedAt).toBeGreaterThanOrEqual(0);
    expect(selectSql.indexOf("sc.review_status = 'approved'")).toBeLessThan(stampedAt);
    expect(selectSql.indexOf('sc.raw_name = c.display_name')).toBeLessThan(stampedAt);
  });

  // Minimal LVG roster as `loadHostTokens` would return it (post-join,
  // already collapsed to one entry per channel). Nazuna + Toto + Sumire +
  // Uruha so Toto's footer trips hasRosterFooterPattern (≥3 OTHER talents).
  const RM_HOST_TOKENS: HostTokens[] = [
    { channelId: 'ch-nazuna', slug: 'kaga-nazuna', displayName: '花芽なずな', chipTokens: ['kaga-nazuna', '花芽なずな', 'nazuna_kaga'] },
    { channelId: 'ch-toto', slug: 'kogara-toto', displayName: '小雀とと', chipTokens: ['kogara-toto', '小雀とと', 'toto_kogara'] },
    { channelId: 'ch-sumire', slug: 'kaga-sumire', displayName: '花芽すみれ', chipTokens: ['kaga-sumire', '花芽すみれ', 'sumire_kaga'] },
    { channelId: 'ch-uruha', slug: 'ichinose-uruha', displayName: '一ノ瀬うるは', chipTokens: ['ichinose-uruha', '一ノ瀬うるは', 'uruha_ichinose'] },
  ];

  it('source SELECT applies the ±6h window in SQL (not after the dump)', async () => {
    executeMock.mockReset();
    loadHostTokensMock.mockReset();
    loadHostTokensMock.mockResolvedValue(RM_HOST_TOKENS);
    executeMock
      .mockResolvedValueOnce([
        {
          id: 'rm-1',
          stream_id: 'stream-nazuna',
          target_channel_id: 'ch-nazuna',
          matched_channel_id: 'ch-toto',
          anchor_epoch: 1000,
        },
      ])
      .mockResolvedValueOnce([]);

    const summary = await runCleanupReverseMentionPhantoms({
      signal: new AbortController().signal,
      dryRun: true,
      limit: null,
    });

    expect(executeMock).toHaveBeenCalledTimes(2);
    const sourceSql = flattenSqlText(executeMock.mock.calls[1]?.[0]);
    expect(sourceSql).toContain('audit_anchor');
    expect(sourceSql).toContain('VALUES');
    expect(sourceSql).toMatch(/EXISTS/i);
    expect(sourceSql).toContain('anchor_epoch');
    // Regression: a channel_id IN (...) dump without the window predicate
    // shipped ~31K title+description rows (~67 MB) per nightly run.
    expect(sourceSql).not.toMatch(
      /FROM stream s\s+WHERE s\.channel_id IN \([^)]+\)\s*$/s,
    );
    expect(summary).toMatchObject({
      source_rows: 0,
      source_bytes: 0,
      total_audited: 1,
      phantoms_found: 1,
      deleted: 0,
      dry_run: true,
    });
  });

  it('honours --dry-run: flags the footer phantom but issues no DELETE', async () => {
    executeMock.mockReset();
    loadHostTokensMock.mockReset();
    loadHostTokensMock.mockResolvedValue(RM_HOST_TOKENS);
    let call = 0;
    executeMock.mockImplementation(() => {
      call += 1;
      if (call === 1) {
        // candidate rows — one phantom on Nazuna's ended solo chipping Toto.
        return Promise.resolve([
          {
            id: 'rm-phantom',
            stream_id: 'stream-nazuna-mahjong',
            target_channel_id: 'ch-nazuna',
            matched_channel_id: 'ch-toto',
            anchor_epoch: 1000,
          },
        ]);
      }
      if (call === 2) {
        // source streams for ch-toto — solo DBD, LVG footer, title silent.
        return Promise.resolve([
          {
            channel_id: 'ch-toto',
            title: '【DBD】ソロ',
            description: TOTO_LVG_FOOTER_DESC,
            anchor_epoch: 1200,
          },
        ]);
      }
      throw new Error('dry-run issued an unexpected (DELETE?) statement');
    });

    const summary = await runCleanupReverseMentionPhantoms({
      signal: new AbortController().signal,
      dryRun: true,
      limit: null,
    });

    // 2 execute() SELECTs (candidates + sources); loadHostTokens is stubbed.
    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({
      total_audited: 1,
      phantoms_found: 1,
      deleted: 0,
      dry_run: true,
      source_rows: 1,
      source_bytes: expect.any(Number),
    });
    expect(summary.source_bytes).toBeGreaterThan(0);
  });

  it('executes the DELETE batch when not in dry-run mode', async () => {
    executeMock.mockReset();
    loadHostTokensMock.mockReset();
    loadHostTokensMock.mockResolvedValue(RM_HOST_TOKENS);
    // 1: candidates, 2: sources, 3: DELETE … RETURNING.
    executeMock
      .mockResolvedValueOnce([
        {
          id: 'rm-phantom',
          stream_id: 'stream-nazuna-mahjong',
          target_channel_id: 'ch-nazuna',
          matched_channel_id: 'ch-toto',
          anchor_epoch: 1000,
        },
      ])
      .mockResolvedValueOnce([
        {
          channel_id: 'ch-toto',
          title: '【DBD】ソロ',
          description: TOTO_LVG_FOOTER_DESC,
          anchor_epoch: 1200,
        },
      ])
      .mockResolvedValueOnce([{ id: 'rm-phantom' }]);

    const summary = await runCleanupReverseMentionPhantoms({
      signal: new AbortController().signal,
      dryRun: false,
      limit: null,
    });

    expect(executeMock).toHaveBeenCalledTimes(3);
    expect(summary).toMatchObject({
      total_audited: 1,
      phantoms_found: 1,
      deleted: 1,
      dry_run: false,
    });
  });
});
