'use client';

/**
 * Client wrapper around the chat-highlights data. Owns the UI state:
 *
 *  - Collapse toggle (header click), persisted to localStorage so the
 *    preference survives navigation and reload.
 *  - Tabs: "SCs" (super-chat totals + paid timeline events) and
 *    "Mods + Members" (roster appearances + owner/moderator/member chats).
 *
 * The server component fetches data and hands it down as a plain object,
 * so this file stays free of DB or i18n-server imports.
 *
 * Layout is the "dense list" design: paid + mod events render as
 * single-line rows with a tier-coloured swatch on the left, name + inline
 * truncated message in the middle, and amount/role + ▶ timestamp on the
 * right. Clicking the top of a row that has a message toggles an
 * expanded state that shows the full message wrapping below; the expanded
 * body itself is not a toggle target so the viewer can select/copy text
 * and follow links. Clicking the ▶ timestamp seeks the embedded player
 * in-page via the shared SEEK_EVENT bus rather than opening a new
 * youtube.com tab.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { avatarAt } from '@/lib/img';
import { translate, type Locale } from '@/lib/i18n';
// Pull from `highlights-shared` (not `queries`) so the client bundle never
// resolves `@tsukimi/db` — that package imports `postgres`, which depends
// on Node built-ins (`net`, `tls`, `fs`, `perf_hooks`) and breaks the
// webpack browser build.
import {
  formatScAmount,
  highlightsListLooksIncomplete,
  type ChatHighlights,
  type MonitorSeries,
  type NotableEvent,
  type RosterAppearance,
} from '@/lib/chat/highlights-shared';
import { ChatMessageBody, chatEventHasBody } from '@/lib/chat/message-body';
import { formatTimecode } from '@/lib/utils';
import { SEEK_EVENT, type SeekEventDetail } from './_description';
import {
  STREAM_STATUS_EVENT,
  type StreamStatusEventDetail,
} from '@/components/stream-live-state';
import { useVisibleInterval } from '@/lib/client-query';

import type { StreamCollaboratorRow } from '@/lib/collaborators/types';
import { refreshedChips } from '@/lib/collaborators/refresh';
import { useCollaboratorRefresh } from './_collaborator-refresh';
import { CollaboratorChips } from './_collaborator-chips';

const COLLAB_LABELS = { 'zh-Hant': '合作成員', 'zh-Hans': '合作成员', en: 'Collaborators', ja: 'コラボ' };
const COLLAB_HINTS = { 'zh-Hant': '點選標示直播／重溫的成員，觀看對方的視角。', 'zh-Hans': '点击标示直播／重播的成员，观看对方的视角。', en: 'Select a LIVE / VOD collaborator to open their stream.', ja: 'LIVE / VOD のメンバーを選ぶと、その配信を開きます。' };

const COLLAPSE_KEY = 'ts-chat-hl-collapsed';
const TAB_KEY = 'ts-chat-hl-tab';
const PAID_EVENT_TYPES: ReadonlySet<NotableEvent['eventType']> = new Set([
  'superchat',
  'super_sticker',
  'pinned',
]);

type TabId = 'stats' | 'sc' | 'mods' | 'collabs';
type T = (
  key: Parameters<typeof translate>[1],
  values?: Parameters<typeof translate>[2],
) => string;

interface Props {
  collaborators?: StreamCollaboratorRow[];
  refreshCollaborators?: boolean;
  /** Oldest underlying read in the complete SSR seed; absent means fetch now. */
  seedFetchedAtMs?: number;
  data: ChatHighlights | null;
  monitor: MonitorSeries | null;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  locale: Locale;
  streamStatus: 'live' | 'scheduled' | 'ended';
  /** ISO string — Date objects can't cross the server→client serialization boundary directly. */
  actualStartAtIso: string | null;
  actualEndAtIso: string | null;
}

/**
 * Wire shape of /api/stream/[platform]/[videoId]/highlights. Same bundle as
 * the RSC props, but JSON: the `Date` fields arrive as ISO strings and are
 * revived in {@link reviveHighlights} so the render code keeps one type.
 */
interface HighlightsWire {
  status: 'live' | 'scheduled' | 'ended';
  actualStartAt: string | null;
  actualEndAt: string | null;
  data:
    | (Omit<ChatHighlights, 'rosterAppearances' | 'notableEvents'> & {
        rosterAppearances: (Omit<RosterAppearance, 'firstSeenAt'> & { firstSeenAt: string })[];
        notableEvents: (Omit<NotableEvent, 'tsEmitted'> & { tsEmitted: string })[];
      })
    | null;
  monitor: MonitorSeries | null;
}

function reviveHighlights(wire: HighlightsWire['data']): ChatHighlights | null {
  if (!wire) return null;
  return {
    ...wire,
    rosterAppearances: wire.rosterAppearances.map((a) => ({
      ...a,
      firstSeenAt: new Date(a.firstSeenAt),
    })),
    notableEvents: wire.notableEvents.map((e) => ({
      ...e,
      tsEmitted: new Date(e.tsEmitted),
    })),
  };
}

function liveBundleFromWire(json: HighlightsWire, prev: LiveBundle): LiveBundle {
  return {
    // The bundle queries return null on transient DB errors by design;
    // keep the last good payload rather than flashing the empty state.
    data: reviveHighlights(json.data) ?? prev.data,
    monitor: json.monitor ?? prev.monitor,
    streamStatus: json.status,
    actualStartAtIso: json.actualStartAt,
    actualEndAtIso: json.actualEndAt,
  };
}

async function pullHighlights(
  platform: string,
  platformVideoId: string,
  signal: AbortSignal,
): Promise<HighlightsWire | null> {
  const res = await fetch(
    `/api/stream/${platform}/${encodeURIComponent(platformVideoId)}/highlights`,
    { signal },
  );
  if (!res.ok) return null;
  return (await res.json()) as HighlightsWire;
}

/** The live-updatable slice of the panel's props (see the poll effect below). */
interface LiveBundle {
  data: ChatHighlights | null;
  monitor: MonitorSeries | null;
  streamStatus: 'live' | 'scheduled' | 'ended';
  actualStartAtIso: string | null;
  actualEndAtIso: string | null;
}

export function ChatHighlightsPanel({
  seedFetchedAtMs,
  collaborators: initialCollaborators = [],
  refreshCollaborators = false,
  data: initialData,
  monitor: initialMonitor,
  platform,
  platformVideoId,
  locale,
  streamStatus: initialStreamStatus,
  actualStartAtIso: initialStartAtIso,
  actualEndAtIso: initialEndAtIso,
}: Props) {
  const collabUpdate = useCollaboratorRefresh();
  const collaborators = refreshCollaborators ? refreshedChips(initialCollaborators, collabUpdate?.snapshot ?? null) : initialCollaborators;
  const maySkipInitialPoll = useRef(false);
  // Hydrate from localStorage after mount to avoid SSR/CSR mismatch — server
  // renders with the defaults (expanded, "stats" tab) and the effect below
  // swaps to the persisted state.
  const [collapsed, setCollapsed] = useState(false);
  const [selectedTab, setActiveTab] = useState<TabId>('stats');
  const activeTab = selectedTab === 'collabs' && collaborators.length === 0 ? 'stats' : selectedTab;

  useEffect(() => {
    try {
      if (window.localStorage.getItem(COLLAPSE_KEY) === '1') setCollapsed(true);
      const saved = window.localStorage.getItem(TAB_KEY);
      if (saved === 'stats' || saved === 'sc' || saved === 'mods' || saved === 'collabs') setActiveTab(saved);
    } catch {
      // localStorage can throw in Safari private mode / iframe sandboxes.
    }
  }, []);

  // Server props seed the state; the poll below overwrites it while live.
  const [live, setLive] = useState<LiveBundle>({
    data: initialData,
    monitor: initialMonitor,
    streamStatus: initialStreamStatus,
    actualStartAtIso: initialStartAtIso,
    actualEndAtIso: initialEndAtIso,
  });
  const { data, monitor, streamStatus, actualStartAtIso } = live;
  // True while a fill-in fetch is in flight (or about to be). Lets the SC /
  // mods tabs show a loading state instead of "no records" when the SSR
  // payload looks truncated — the exact screenshot: chart has SC bars, list
  // says empty.
  const [awaitingFill, setAwaitingFill] = useState(() =>
    highlightsListLooksIncomplete(initialData, initialMonitor),
  );

  // SPA navigations between watch pages can reuse this client instance.
  // Re-seed from the new server props; the live poll must not be clobbered
  // by a later identity change of the same stream's payload.
  useEffect(() => {
    // Consume this allowance only on the first visible mount of this stream.
    // Hidden-tab catch-up and scheduled→live transitions must fetch immediately.
    maySkipInitialPoll.current = document.visibilityState === 'visible'
      && initialStreamStatus === 'live'
      && initialData !== null && initialMonitor !== null
      && !highlightsListLooksIncomplete(initialData, initialMonitor);
    setLive({
      data: initialData,
      monitor: initialMonitor,
      streamStatus: initialStreamStatus,
      actualStartAtIso: initialStartAtIso,
      actualEndAtIso: initialEndAtIso,
    });
    setAwaitingFill(highlightsListLooksIncomplete(initialData, initialMonitor));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stream identity only
  }, [platform, platformVideoId]);

  // Follow the status broadcast from <StreamLiveState>'s snapshot poll. The
  // panel's own poll below is gated on `streamStatus === 'live'`, and that
  // status used to be whatever the server rendered — so a page opened on a
  // scheduled stream never started polling when the stream went live, and
  // the monitor stayed frozen until a manual refresh. Flipping the state
  // here opens (or, on 'ended', closes) the poll gate automatically.
  useEffect(() => {
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<StreamStatusEventDetail>).detail;
      if (!detail || detail.platform !== platform || detail.videoId !== platformVideoId) return;
      setLive((prev) =>
        prev.streamStatus === detail.status ? prev : { ...prev, streamStatus: detail.status },
      );
    };
    window.addEventListener(STREAM_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(STREAM_STATUS_EVENT, onStatus);
  }, [platform, platformVideoId]);

  // Keep the live chart fresh on a 30s heartbeat — matches the worker's
  // live-tier poll cadence so a new snapshot row typically lands between two
  // polls. Only fires while the stream is live; ended streams are static,
  // scheduled streams have no data to refresh. Skips when the panel is
  // collapsed or the tab is hidden to avoid waking the server while the
  // viewer isn't looking.
  //
  // Deliberately a JSON fetch, NOT `router.refresh()`: re-rendering the whole
  // force-dynamic /watch RSC tree knocks the embedded YouTube player back to
  // its unstarted state — the documented failure that made
  // `StreamStatusRefresh` skip /watch routes entirely.
  //
  // useVisibleInterval (lib/client-query) supplies the mechanics: immediate
  // first fetch, hidden-tab skipping, focus catch-up, no-overlap scheduling.
  useVisibleInterval(
    async (signal) => {
      if (maySkipInitialPoll.current) {
        maySkipInitialPoll.current = false;
        const age = seedFetchedAtMs === undefined ? Infinity : Date.now() - seedFetchedAtMs;
        // Match the endpoint's 15s freshness budget. Invalid/future timestamps
        // fall back to the normal immediate request, as do legacy SSR payloads.
        if (age >= 0 && age < 15_000) return;
      }
      try {
        const json = await pullHighlights(platform, platformVideoId, signal);
        // Collapsing the panel or the stream going ended tears the loop down
        // mid-flight; without this the response still commits and writes
        // live-stream state onto an ended stream.
        if (signal.aborted) return;
        if (!json) {
          setAwaitingFill(false);
          return;
        }
        setLive((prev) => liveBundleFromWire(json, prev));
        setAwaitingFill(false);
      } catch {
        // network blip or abort; the next interval retries
        if (!signal.aborted) setAwaitingFill(false);
      }
    },
    30_000,
    {
      enabled: streamStatus === 'live' && !collapsed,
      resetKey: `${platform}/${platformVideoId}`,
    },
  );

  // Ended (and scheduled) streams don't poll — a slot-deadline miss on the
  // highlight bundle used to stick as "no Super Chats / no mod comments"
  // until the viewer refreshed. One JSON fetch against the same endpoint
  // the live poll uses recovers that without `router.refresh()` (which
  // resets the embedded player). Live streams skip this: the interval
  // above already fires immediately on gate-open.
  useEffect(() => {
    if (collapsed) return;
    if (streamStatus === 'live') return;
    if (!highlightsListLooksIncomplete(data, monitor)) {
      setAwaitingFill(false);
      return;
    }
    const ctrl = new AbortController();
    setAwaitingFill(true);
    void (async () => {
      try {
        const json = await pullHighlights(platform, platformVideoId, ctrl.signal);
        if (ctrl.signal.aborted) return;
        if (json) setLive((prev) => liveBundleFromWire(json, prev));
      } catch {
        // network blip or abort; empty state is shown once awaitingFill clears
      } finally {
        if (!ctrl.signal.aborted) setAwaitingFill(false);
      }
    })();
    return () => ctrl.abort();
    // data/monitor are read from the render that opened this gate, not
    // listed, so a successful fill doesn't re-arm the fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapsed, streamStatus, platform, platformVideoId]);

  // Client component: bind translate() directly (NOT tFor from i18n-server —)
  // that module pulls next/headers + @tsukimi/db into the browser bundle).
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) =>
    translate(locale, key, values);

  const persistCollapsed = (next: boolean) => {
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
    } catch {}
  };
  const persistTab = (next: TabId) => {
    setActiveTab(next);
    try {
      window.localStorage.setItem(TAB_KEY, next);
    } catch {}
  };

  // SC totals are ranked by major-unit amount so the largest currency leads
  // the strip. Helps the reader anchor on the dominant currency at a glance
  // rather than scanning four near-equal pills.
  const scCurrencies = data
    ? Object.entries(data.state.scTotalsByCurrency)
        .filter(([, m]) => m > 0)
        .sort((a, b) => b[1] - a[1])
    : [];
  const paidEvents = data?.notableEvents.filter((e) => PAID_EVENT_TYPES.has(e.eventType)) ?? [];
  const modMemberEvents =
    data?.notableEvents.filter((e) => !PAID_EVENT_TYPES.has(e.eventType)) ?? [];
  const appearances = data?.rosterAppearances ?? [];

  // Currency totals are an aggregate summary, not list items — only the paid
  // events themselves are countable, so the badge tracks just those (otherwise
  // every active currency inflated the badge past the rendered list length).
  const scCount = paidEvents.length;
  const modCount = appearances.length + modMemberEvents.length;
  const hasChatActivity =
    (data?.state.totalMessagesSeen ?? 0) > 0 ||
    (data?.state.uniqueChattersSeen ?? 0) > 0 ||
    (data?.state.peakMessagesPerMinute ?? 0) > 0;
  const hasMonitorChart =
    !!monitor &&
    (monitor.viewerHistoryFragmented || monitor.viewerSamples.length > 0 ||
      monitor.buckets.some((b) => b.scCount > 0));
  const isEmpty =
    scCount === 0 && modCount === 0 && !hasChatActivity && !hasMonitorChart && collaborators.length === 0;

  // Live/scheduled with nothing to show: stay MOUNTED (listener + poll above
  // keep running so the panel can appear the moment data lands after a
  // go-live) but render nothing — an "aren't available yet" explainer reads
  // like a permanent state while the worker simply hasn't gotten there.
  // Ended streams keep the explainer: for them it's the truth.
  if (isEmpty && streamStatus !== 'ended') return null;

  return (
    <section
      className={`ts-chat-hl${collapsed ? ' ts-chat-hl--collapsed' : ''}`}
      aria-labelledby="chat-hl-heading"
    >
      <button
        type="button"
        className="ts-chat-hl__header"
        onClick={() => persistCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        aria-controls="chat-hl-body"
      >
        <span id="chat-hl-heading" className="ts-chat-hl__heading">
          {t('chatHighlights.title')}
        </span>
        <span className="ts-chat-hl__toggle" aria-hidden>
          {collapsed ? '▾' : '▴'}
        </span>
      </button>

      {!collapsed && (
        <div id="chat-hl-body" className="ts-chat-hl__body">
          {isEmpty ? (
            <p className="ts-chat-hl__empty">{t('chatHighlights.emptyExplainer')}</p>
          ) : (
            <>
              <div className="ts-chat-hl__tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'stats'}
                  className={`ts-chat-hl__tab${activeTab === 'stats' ? ' ts-chat-hl__tab--active' : ''}`}
                  onClick={() => persistTab('stats')}
                >
                  {t('chatHighlights.tabStats')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'sc'}
                  className={`ts-chat-hl__tab${activeTab === 'sc' ? ' ts-chat-hl__tab--active' : ''}`}
                  onClick={() => persistTab('sc')}
                >
                  {t('chatHighlights.tabSc')}
                  {scCount > 0 && (
                    <span className="ts-chat-hl__tab-count">{scCount}</span>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'mods'}
                  className={`ts-chat-hl__tab${activeTab === 'mods' ? ' ts-chat-hl__tab--active' : ''}`}
                  onClick={() => persistTab('mods')}
                >
                  {t('chatHighlights.tabModsMembers')}
                  {modCount > 0 && (
                    <span className="ts-chat-hl__tab-count">{modCount}</span>
                  )}
                </button>
                {collaborators.length > 0 && <button type="button" role="tab" aria-selected={activeTab === 'collabs'} className={`ts-chat-hl__tab${activeTab === 'collabs' ? ' ts-chat-hl__tab--active' : ''}`} onClick={() => persistTab('collabs')}>{COLLAB_LABELS[locale]}<span className="ts-chat-hl__tab-count">{collaborators.length}</span></button>}
              </div>

              {activeTab === 'collabs' ? (
                <div className="mw-monitor-collabs"><p>{COLLAB_HINTS[locale]}</p><CollaboratorChips collabs={collaborators} locale={locale}/></div>
              ) : activeTab === 'stats' ? (
                <StatsTab monitor={monitor} t={t} locale={locale} />
              ) : activeTab === 'sc' ? (
                <ScTab
                  scCurrencies={scCurrencies}
                  events={paidEvents}
                  eventsPersisted={data?.state.eventsPersisted ?? 0}
                  actualStartAtIso={actualStartAtIso}
                  loading={awaitingFill && scCount === 0}
                  t={t}
                  locale={locale}
                />
              ) : (
                <ModsMembersTab
                  appearances={appearances}
                  events={modMemberEvents}
                  actualStartAtIso={actualStartAtIso}
                  loading={awaitingFill && modCount === 0}
                  t={t}
                  locale={locale}
                />
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function StatsTab({
  monitor,
  t,
  locale,
}: {
  monitor: MonitorSeries | null;
  t: T;
  locale: Locale;
}) {
  if (!monitor || monitor.buckets.length === 0) {
    return <p className="ts-chat-hl__empty">{t('chatHighlights.statsTabEmpty')}</p>;
  }
  return (
    <div className="ts-chat-hl__chart-wrap">
      {monitor.viewerHistoryFragmented ? <p className="ts-chat-hl__empty">{t('chatHighlights.viewerHistoryFragmented')}</p> : null}
      <EnergyChart series={monitor} t={t} locale={locale} />
      <ChartLegend
        hasViewers={monitor.hasViewerSeries}
        hasSc={monitor.buckets.some((b) => b.scCount > 0)}
        t={t}
      />
    </div>
  );
}

/**
 * Two-lane time-series chart sharing one X axis (offset from stream start):
 *
 *  - A viewer-count curve drawn from raw snapshot samples, smoothed with
 *    monotone cubic interpolation and filled with a fading area gradient.
 *    Its Y axis is anchored to the viewer series (peak / half / 0).
 *  - A dedicated SC lane above it, where each bucket with paid activity
 *    rises as a rounded pill whose height encodes the count.
 *
 * The lanes are stacked rather than overlaid so neither series has to be
 * read through the other — the previous layout pinned SC dots at the top
 * of the plot, where a busy viewer curve ran straight through them and the
 * count was encoded only in a ±1.5px radius change.
 */
function EnergyChart({
  series,
  t,
  locale,
}: {
  series: MonitorSeries;
  t: T;
  locale: Locale;
}) {
  // Wide enough to read minute-grain peaks, short enough not to dominate the
  // sidebar. PAD_L is wider when there's a viewer series so the y-axis tick
  // labels (0 / half / peak) sit outside the plot without crowding it.
  const W = 600;
  const H = 170;
  const PAD_L = series.hasViewerSeries ? 38 : 6;
  const PAD_R = 6;
  const PAD_T = 8;
  const PAD_B = 18;
  const plotW = W - PAD_L - PAD_R;

  const buckets = series.buckets;
  // The SC lane only claims vertical space when there's paid activity to put
  // in it — a stream with no SCs gives its full height to the viewer curve.
  const scBuckets = buckets.filter((b) => b.scCount > 0);
  const SC_LANE = scBuckets.length > 0 ? 26 : 0;
  const plotTop = PAD_T + SC_LANE;
  const plotH = H - PAD_B - plotTop;

  const maxX = Math.max(1, series.durationSeconds);
  const xScale = (offsetSeconds: number) =>
    PAD_L + (offsetSeconds / maxX) * plotW;
  const yBottom = plotTop + plotH;
  const yScale = (norm: number) => yBottom - norm * plotH;

  const maxViewers = Math.max(
    1,
    ...series.viewerSamples.map((s) => s.viewers),
  );
  const numberFmt = new Intl.NumberFormat(locale);

  // Viewer line: drawn directly through the raw snapshot samples rather
  // than aggregated per bucket. The poll cadence is per-channel and varies
  // (observed median ~90s — some poll cycles run but write no row when
  // YouTube omits concurrentViewers), so bucket-aggregation used to leave
  // empty buckets between samples and chop the line into disconnected
  // segments.
  //
  // A real outage (>10 min between two consecutive samples) means the worker
  // recorded nothing for that window — confirmed to be daemon downtime, not a
  // viewer dip. We don't draw a SOLID line across it (that would invent a
  // trend that never happened), but we DO bridge it with a faint dashed
  // connector so the eye can follow continuity while still reading the span
  // as "no data here".
  const OUTAGE_BREAK_SECONDS = 600;
  const viewerSegmentPoints: Pt[][] = [];
  {
    let current: Pt[] = [];
    let prevOffset: number | null = null;
    const flush = () => {
      if (current.length > 0) viewerSegmentPoints.push(current);
      current = [];
    };
    for (const s of series.viewerSamples) {
      if (s.breakBefore ?? (!series.viewerGapsVerified && prevOffset != null && s.offsetSeconds - prevOffset > OUTAGE_BREAK_SECONDS)) {
        flush();
      }
      current.push({
        x: xScale(s.offsetSeconds),
        y: yScale(s.viewers / maxViewers),
      });
      prevOffset = s.offsetSeconds;
    }
    flush();
  }
  // Solid curve per contiguous run (needs ≥2 points to draw a path), plus a
  // matching area path closed down to the baseline so the curve reads as a
  // filled volume rather than a floating hairline.
  const drawnSegments = viewerSegmentPoints.filter((seg) => seg.length >= 2);
  const viewerSegments = drawnSegments.map((seg) => monotonePath(seg));
  const viewerAreas = drawnSegments.map(
    (seg, i) =>
      `${viewerSegments[i]} L ${seg[seg.length - 1]!.x.toFixed(1)} ${yBottom.toFixed(1)}` +
      ` L ${seg[0]!.x.toFixed(1)} ${yBottom.toFixed(1)} Z`,
  );
  // Dashed bridges across each outage: last point before the gap → first
  // point after it. A 1-point run still anchors a bridge even though it
  // can't draw a solid segment.
  const viewerBridges: string[] = [];
  for (let i = 1; i < viewerSegmentPoints.length; i++) {
    const prev = viewerSegmentPoints[i - 1]!;
    const next = viewerSegmentPoints[i]!;
    const a = prev[prev.length - 1]!;
    const b = next[0]!;
    viewerBridges.push(
      `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} L ${b.x.toFixed(1)} ${b.y.toFixed(1)}`,
    );
  }

  // SC arrivals: one rounded pill per bucket, rising from the lane's floor.
  // Heights use a square-root scale — a linear one lets a single 30-SC burst
  // flatten every ordinary bucket to a nub, and the interesting signal here
  // is *when* SCs clustered, not the exact ratio between clusters.
  const maxSc = Math.max(1, ...scBuckets.map((b) => b.scCount));
  const scBase = PAD_T + SC_LANE;
  const scMaxH = SC_LANE - 4;
  const scWidth = Math.min(5, Math.max(1.8, (plotW / Math.max(1, buckets.length)) * 0.7));
  const scColumns = scBuckets.map((b) => {
    const h = Math.max(2.5, Math.sqrt(b.scCount / maxSc) * scMaxH);
    return {
      x: xScale(b.offsetSeconds + series.bucketSeconds / 2) - scWidth / 2,
      y: scBase - h,
      h,
      count: b.scCount,
    };
  });

  // X-axis labels — start, mid, end. We label in hours when the stream is
  // longer than 1h, minutes otherwise.
  const xTickLabels = buildXTickLabels(series.durationSeconds);
  // Y-axis ticks anchored to the viewer series — peak / half / 0. We
  // only show these when there's actually a viewer series to anchor
  // them to; otherwise the labels would lie about what the chat-area
  // height represents (it's a different normalization).
  const yTickValues = series.hasViewerSeries
    ? [maxViewers, Math.round(maxViewers / 2), 0]
    : [];

  // Hover tooltip ("sticky note"): track the pointer over the plot and snap
  // to the nearest viewer sample, surfacing its exact count + timestamp. We
  // store the resolved sample index plus its position as percentages of the
  // viewBox so the HTML tooltip lines up regardless of the SVG's rendered
  // size (it scales fluidly with the sidebar width).
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hover, setHover] = useState<{ i: number; leftPct: number; topPct: number } | null>(null);
  const samples = series.viewerSamples;
  const canHover = series.hasViewerSeries && samples.length > 0;

  const handleHover = (clientX: number) => {
    const svg = svgRef.current;
    if (!svg || samples.length === 0) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0) return;
    const targetOffset = (((clientX - rect.left) / rect.width) * W - PAD_L) / plotW * maxX;
    let nearest = 0;
    let best = Infinity;
    for (let k = 0; k < samples.length; k++) {
      const d = Math.abs(samples[k]!.offsetSeconds - targetOffset);
      if (d < best) {
        best = d;
        nearest = k;
      }
    }
    const s = samples[nearest];
    if (!s) return;
    setHover({
      i: nearest,
      leftPct: (xScale(s.offsetSeconds) / W) * 100,
      topPct: (yScale(s.viewers / maxViewers) / H) * 100,
    });
  };

  const hoverSample = hover ? samples[hover.i] ?? null : null;

  return (
    <div className="ts-chat-hl__chart-figure">
    <svg
      ref={svgRef}
      className="ts-chat-hl__chart"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={t('chatHighlights.tabStats')}
      onMouseMove={canHover ? (e) => handleHover(e.clientX) : undefined}
      onMouseLeave={canHover ? () => setHover(null) : undefined}
    >
      <title>{t('chatHighlights.tabStats')}</title>
      <defs>
        <linearGradient id="ts-hl-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" className="ts-chat-hl__chart-grad-top" />
          <stop offset="100%" className="ts-chat-hl__chart-grad-bottom" />
        </linearGradient>
      </defs>
      {/* Grid first so the area fill and curve paint over it, not under. */}
      {yTickValues.map((v) => (
        <line
          key={`g${v}`}
          x1={PAD_L.toFixed(1)}
          x2={(W - PAD_R).toFixed(1)}
          y1={yScale(v / maxViewers).toFixed(1)}
          y2={yScale(v / maxViewers).toFixed(1)}
          className="ts-chat-hl__chart-grid"
          aria-hidden
        />
      ))}
      {viewerAreas.map((d, i) => (
        <path key={`va${i}`} d={d} className="ts-chat-hl__chart-area" aria-hidden />
      ))}
      {viewerBridges.map((d, i) => (
        <path key={`vb${i}`} d={d} className="ts-chat-hl__chart-bridge" aria-hidden />
      ))}
      {viewerSegments.map((d, i) => (
        <path
          key={`v${i}`}
          d={d}
          pathLength={1}
          className="ts-chat-hl__chart-viewers"
        />
      ))}
      {scColumns.map((c, i) => (
        <rect
          key={`sc${i}`}
          x={c.x.toFixed(1)}
          y={c.y.toFixed(1)}
          width={scWidth.toFixed(1)}
          height={c.h.toFixed(1)}
          rx={(scWidth / 2).toFixed(1)}
          className="ts-chat-hl__chart-sc"
        >
          <title>{`SC × ${numberFmt.format(c.count)}`}</title>
        </rect>
      ))}
      {yTickValues.map((v) => (
        <text
          key={`y${v}`}
          x={(PAD_L - 4).toFixed(1)}
          y={(yScale(v / maxViewers) + 3).toFixed(1)}
          className="ts-chat-hl__chart-axis ts-chat-hl__chart-axis--y"
          textAnchor="end"
        >
          {numberFmt.format(v)}
        </text>
      ))}
      {xTickLabels.map((tick) => (
        <text
          key={tick.offset}
          x={xScale(tick.offset).toFixed(1)}
          y={(H - 4).toFixed(1)}
          className="ts-chat-hl__chart-axis"
          textAnchor={
            tick.offset === 0
              ? 'start'
              : tick.offset === series.durationSeconds
                ? 'end'
                : 'middle'
          }
        >
          {tick.label}
        </text>
      ))}
      {hover && hoverSample && (
        <g className="ts-chat-hl__chart-cursor" aria-hidden>
          <line
            x1={xScale(hoverSample.offsetSeconds).toFixed(1)}
            x2={xScale(hoverSample.offsetSeconds).toFixed(1)}
            y1={plotTop.toFixed(1)}
            y2={yBottom.toFixed(1)}
          />
          <circle
            cx={xScale(hoverSample.offsetSeconds).toFixed(1)}
            cy={yScale(hoverSample.viewers / maxViewers).toFixed(1)}
            r={3.2}
          />
        </g>
      )}
    </svg>
    {hover && hoverSample && (
      <div
        className="ts-chat-hl__chart-tip"
        style={{
          left: `${Math.min(88, Math.max(12, hover.leftPct))}%`,
          top: `${hover.topPct}%`,
        }}
        aria-hidden
      >
        <span className="ts-chat-hl__chart-tip-val">
          {numberFmt.format(hoverSample.viewers)}
        </span>
        <span className="ts-chat-hl__chart-tip-time">
          {formatTimecode(hoverSample.offsetSeconds)}
        </span>
      </div>
    )}
    </div>
  );
}

function ChartLegend({
  hasViewers,
  hasSc,
  t,
}: {
  hasViewers: boolean;
  hasSc: boolean;
  t: T;
}) {
  return (
    <ul className="ts-chat-hl__chart-legend">
      {hasViewers && (
        <li className="ts-chat-hl__chart-legend-item ts-chat-hl__chart-legend-item--viewers">
          {t('chatHighlights.chartLegendViewers')}
        </li>
      )}
      {hasSc && (
        <li className="ts-chat-hl__chart-legend-item ts-chat-hl__chart-legend-item--sc">
          {t('chatHighlights.chartLegendSc')}
        </li>
      )}
    </ul>
  );
}

interface Pt {
  x: number;
  y: number;
}

/**
 * Build an SVG path through `pts` using monotone cubic interpolation
 * (Fritsch–Carlson).
 *
 * Deliberately not Catmull-Rom: that overshoots around sharp changes, so a
 * raid spike would sprout a phantom dip on either side of it and a run of
 * flat samples would bulge. This curve is read as a measurement, so it must
 * never invent a peak or a trough the snapshots don't contain — between any
 * two samples the interpolant stays within their range.
 */
function monotonePath(pts: Pt[]): string {
  const n = pts.length;
  if (n === 0) return '';
  const at = (i: number) => pts[i]!;
  const move = `M ${at(0).x.toFixed(1)} ${at(0).y.toFixed(1)}`;
  if (n === 1) return move;
  if (n === 2) return `${move} L ${at(1).x.toFixed(1)} ${at(1).y.toFixed(1)}`;

  // Secant slopes between consecutive points.
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const w = at(i + 1).x - at(i).x;
    dx.push(w);
    m.push(w === 0 ? 0 : (at(i + 1).y - at(i).y) / w);
  }

  // Tangents: zero at every local extremum (which is what kills overshoot),
  // otherwise a weighted harmonic mean of the neighbouring secants.
  const tan: number[] = new Array(n);
  tan[0] = m[0]!;
  tan[n - 1] = m[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const prev = m[i - 1]!;
    const next = m[i]!;
    if (prev * next <= 0) {
      // Sign change or a flat neighbour — both m's are non-zero and
      // opposite, or one is zero. Either way the point is an extremum.
      tan[i] = 0;
    } else {
      const w1 = 2 * dx[i]! + dx[i - 1]!;
      const w2 = dx[i]! + 2 * dx[i - 1]!;
      tan[i] = (w1 + w2) / (w1 / prev + w2 / next);
    }
  }

  // Cubic Hermite → cubic Bézier control points.
  let d = move;
  for (let i = 0; i < n - 1; i++) {
    const a = at(i);
    const b = at(i + 1);
    const third = dx[i]! / 3;
    const c1y = a.y + tan[i]! * third;
    const c2y = b.y - tan[i + 1]! * third;
    d +=
      ` C ${(a.x + third).toFixed(1)} ${c1y.toFixed(1)},` +
      ` ${(b.x - third).toFixed(1)} ${c2y.toFixed(1)},` +
      ` ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
  }
  return d;
}

function buildXTickLabels(durationSeconds: number): { offset: number; label: string }[] {
  if (durationSeconds <= 0) return [];
  const useHours = durationSeconds >= 3600;
  const format = (offsetSeconds: number) => {
    if (useHours) {
      const h = offsetSeconds / 3600;
      return `${h.toFixed(h < 10 ? 1 : 0)}h`;
    }
    const m = Math.round(offsetSeconds / 60);
    return `${m}m`;
  };
  return [
    { offset: 0, label: format(0) },
    {
      offset: Math.round(durationSeconds / 2),
      label: format(Math.round(durationSeconds / 2)),
    },
    { offset: durationSeconds, label: format(durationSeconds) },
  ];
}

function ScTab({
  scCurrencies,
  events,
  eventsPersisted,
  actualStartAtIso,
  loading,
  t,
  locale,
}: {
  scCurrencies: [string, number][];
  events: NotableEvent[];
  eventsPersisted: number;
  actualStartAtIso: string | null;
  loading: boolean;
  t: T;
  locale: Locale;
}) {
  if (loading) {
    return (
      <p className="ts-chat-hl__empty" aria-busy="true">
        {t('chatHighlights.tabLoading')}
      </p>
    );
  }
  if (scCurrencies.length === 0 && events.length === 0) {
    return <p className="ts-chat-hl__empty">{t('chatHighlights.scTabEmpty')}</p>;
  }
  return (
    <>
      {scCurrencies.length > 0 && (
        <div
          className="ts-chat-hl__sc-strip"
          role="list"
          aria-label={t('chatHighlights.scTotalsTitle')}
        >
          {scCurrencies.map(([currency, micros], i) => (
            <span key={currency} className="ts-chat-hl__sc-strip-item" role="listitem">
              {i > 0 && (
                <span className="ts-chat-hl__sc-strip-sep" aria-hidden>
                  ·
                </span>
              )}
              <strong className="ts-chat-hl__sc-amount">
                {formatScAmount(micros, currency, locale)}
              </strong>
              <span className="ts-chat-hl__sc-currency">{currency}</span>
            </span>
          ))}
        </div>
      )}
      {events.length > 0 && (
        <div className="ts-chat-hl__section">
          <h3 className="ts-chat-hl__subheading">
            {t('chatHighlights.timelineTitle', {
              count: eventsPersisted || events.length,
            })}
          </h3>
          <ol className="ts-chat-hl__list">
            {events.map((e) => (
              <DenseRow
                key={e.id}
                event={e}
                actualStartAtIso={actualStartAtIso}
                t={t}
                locale={locale}
              />
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

function ModsMembersTab({
  appearances,
  events,
  actualStartAtIso,
  loading,
  t,
  locale,
}: {
  appearances: ChatHighlights['rosterAppearances'];
  events: NotableEvent[];
  actualStartAtIso: string | null;
  loading: boolean;
  t: T;
  locale: Locale;
}) {
  if (loading) {
    return (
      <p className="ts-chat-hl__empty" aria-busy="true">
        {t('chatHighlights.tabLoading')}
      </p>
    );
  }
  if (appearances.length === 0 && events.length === 0) {
    return <p className="ts-chat-hl__empty">{t('chatHighlights.modsTabEmpty')}</p>;
  }
  return (
    <>
      {appearances.length > 0 && (
        <div className="ts-chat-hl__section">
          <h3 className="ts-chat-hl__subheading">
            {t('chatHighlights.membersAppearedTitle', {
              count: appearances.length,
            })}
          </h3>
          <ul className="ts-chat-hl__chips">
            {appearances.map((a) => (
              <li key={a.channelId} className="ts-chat-hl__chip">
                <Link
                  href={`/channel/${a.channelSlug}`}
                  prefetch={false}
                  className="ts-chat-hl__chip-link"
                  title={t('chatHighlights.membersAppearedChipTitle', {
                    name: a.channelDisplayName,
                    count: a.eventCount,
                  })}
                >
                  {a.channelAvatarUrl && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={avatarAt(a.channelAvatarUrl, 48) ?? undefined}
                      alt=""
                      className="ts-chat-hl__chip-avatar"
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  )}
                  <span className="ts-chat-hl__chip-name">
                    {a.channelDisplayName}
                  </span>
                  {a.eventCount > 1 && (
                    <span className="ts-chat-hl__chip-count">
                      ×{a.eventCount}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {events.length > 0 && (
        <div className="ts-chat-hl__section">
          <h3 className="ts-chat-hl__subheading">
            {t('chatHighlights.modsTimelineTitle', { count: events.length })}
          </h3>
          <ol className="ts-chat-hl__list">
            {events.map((e) => (
              <DenseRow
                key={e.id}
                event={e}
                actualStartAtIso={actualStartAtIso}
                t={t}
                locale={locale}
              />
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

function DenseRow({
  event,
  actualStartAtIso,
  t,
  locale,
}: {
  event: NotableEvent;
  actualStartAtIso: string | null;
  t: T;
  locale: Locale;
}) {
  const [expanded, setExpanded] = useState(false);
  const isPaid =
    event.eventType === 'superchat' || event.eventType === 'super_sticker';
  const tierColor = pickTierColor(event);
  const rosterAvatar = event.authorChannel?.avatarUrl
    ? avatarAt(event.authorChannel.avatarUrl, 48)
    : null;
  const displayName =
    event.authorChannel?.displayName ?? event.authorDisplayName;
  const initial = initialLetter(displayName);
  const hasMessage = chatEventHasBody(event);
  // Prefer the worker-persisted offset, but fall back to deriving it from
  // the event's emit time relative to the stream start. The stored
  // `ts_offset_seconds` is null for events ingested before `actual_start_at`
  // was known (common on live streams), which silently dropped the
  // click-to-seek timestamp — recompute it client-side so the SC/mod rows
  // keep their ▶ timestamp.
  const seekOffset = seekOffsetForEvent(event, actualStartAtIso);
  const roleTag = !isPaid ? eventTypeLabel(event.eventType, t) : null;

  const onHeadClick = hasMessage
    ? (e: React.MouseEvent<HTMLDivElement>) => {
        // Let the time button and any nested links handle their own clicks
        // — toggling here would steal their action.
        const target = e.target as HTMLElement;
        if (target.closest('.ts-chat-hl__time, a')) return;
        setExpanded((v) => !v);
      }
    : undefined;

  const onHeadKeyDown = hasMessage
    ? (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        // Let the time button and any nested links handle their own keys
        // — toggling here would steal their action.
        const target = e.target as HTMLElement;
        if (target.closest('.ts-chat-hl__time, a')) return;
        e.preventDefault();
        setExpanded((v) => !v);
      }
    : undefined;

  return (
    <li
      className={`ts-chat-hl__row${hasMessage ? ' ts-chat-hl__row--clickable' : ''}${expanded ? ' ts-chat-hl__row--expanded' : ''}`}
      style={{ ['--tier' as string]: tierColor } as React.CSSProperties}
    >
      <div
        className="ts-chat-hl__row-head"
        onClick={onHeadClick}
        onKeyDown={onHeadKeyDown}
        role={hasMessage ? 'button' : undefined}
        tabIndex={hasMessage ? 0 : undefined}
        aria-expanded={hasMessage ? expanded : undefined}
      >
        <span className="ts-chat-hl__swatch" aria-hidden>
          {rosterAvatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={rosterAvatar}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          ) : (
            <span className="ts-chat-hl__swatch-initial">{initial}</span>
          )}
        </span>
        {event.authorChannel ? (
          <Link
            href={`/channel/${event.authorChannel.slug}`}
            prefetch={false}
            className="ts-chat-hl__name ts-chat-hl__name--linked"
          >
            {displayName}
          </Link>
        ) : (
          <span className="ts-chat-hl__name">{displayName}</span>
        )}
        {hasMessage ? (
          <span className="ts-chat-hl__msg">
            <ChatMessageBody
              message={event.message}
              parts={event.messageParts}
              stickerUrl={event.stickerUrl}
            />
          </span>
        ) : (
          <span className="ts-chat-hl__msg ts-chat-hl__msg--placeholder" aria-hidden />
        )}
        {isPaid && event.amountMicros != null && event.currency && (
          <span className="ts-chat-hl__amt">
            {formatScAmount(event.amountMicros, event.currency, locale)}
          </span>
        )}
        {roleTag && <span className="ts-chat-hl__role">{roleTag}</span>}
        {seekOffset != null && (
          <button
            type="button"
            className="ts-chat-hl__time"
            onClick={(e) => {
              e.stopPropagation();
              dispatchSeek(seekOffset);
            }}
            aria-label={t('chatHighlights.seekAria', {
              time: formatTimecode(seekOffset),
            })}
          >
            ▶ {formatTimecode(seekOffset)}
          </button>
        )}
      </div>
      {expanded && hasMessage && (
        <div className="ts-chat-hl__msg-full">
          <ChatMessageBody
            message={event.message}
            parts={event.messageParts}
            stickerUrl={event.stickerUrl}
          />
        </div>
      )}
    </li>
  );
}

/**
 * Resolve the seconds-from-start offset to seek to for an event. Uses the
 * worker-persisted `tsOffsetSeconds` when present, otherwise derives it from
 * the event's emit time relative to the stream's actual start. Returns null
 * when neither is available (no start time, or a negative/invalid offset).
 */
function seekOffsetForEvent(
  event: NotableEvent,
  actualStartAtIso: string | null,
): number | null {
  if (event.tsOffsetSeconds != null) return event.tsOffsetSeconds;
  if (!actualStartAtIso) return null;
  const startMs = new Date(actualStartAtIso).getTime();
  const emittedMs = new Date(event.tsEmitted).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(emittedMs)) return null;
  const offset = Math.floor((emittedMs - startMs) / 1000);
  return offset >= 0 ? offset : null;
}

function dispatchSeek(seconds: number) {
  window.dispatchEvent(
    new CustomEvent<SeekEventDetail>(SEEK_EVENT, { detail: { seconds } }),
  );
}

function pickTierColor(event: NotableEvent): string {
  // Some persisted bodyBackgroundColor values are malformed hex strings
  // (e.g. "#0e5ffff" — 7 hex digits, invalid as CSS color). Sanitise and
  // fall back to a neutral when the value won't parse, otherwise the
  // swatch silently renders transparent.
  if (event.bodyBackgroundColor && isValidHexColor(event.bodyBackgroundColor)) {
    return event.bodyBackgroundColor;
  }
  // Our own choice of tier colour (unlike the YouTube-supplied
  // bodyBackgroundColor above), so it follows the user's accent.
  if (event.eventType === 'pinned') return 'var(--ts-accent)';
  return 'var(--ts-line-strong)';
}

function isValidHexColor(c: string): boolean {
  return /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(c);
}

function initialLetter(name: string): string {
  const trimmed = name.trim().replace(/^@/, '');
  if (!trimmed) return '?';
  const first = Array.from(trimmed)[0] ?? '?';
  return first.toUpperCase();
}

function eventTypeLabel(type: NotableEvent['eventType'], t: T): string {
  switch (type) {
    case 'superchat':
      return t('chatHighlights.tagSuperchat');
    case 'super_sticker':
      return t('chatHighlights.tagSuperSticker');
    case 'pinned':
      return t('chatHighlights.tagPinned');
    case 'owner_message':
      return t('chatHighlights.tagOwner');
    case 'moderator_message':
      return t('chatHighlights.tagModerator');
    case 'roster_member_chat':
      return t('chatHighlights.tagMember');
  }
}
