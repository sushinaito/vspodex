import { describe, expect, it } from 'vitest';
import {
  highlightsListLooksIncomplete,
  TIMELINE_LIMIT,
  type ChatHighlights,
  type MonitorSeries,
  type NotableEvent,
} from './highlights-shared';

function monitor(overrides: Partial<MonitorSeries> = {}): MonitorSeries {
  return {
    durationSeconds: 3600,
    bucketSeconds: 60,
    buckets: [{ offsetSeconds: 0, scCount: 0, viewers: null }],
    viewerSamples: [],
    hasViewerSeries: false,
    ...overrides,
  };
}

function highlights(overrides: Partial<ChatHighlights> = {}): ChatHighlights {
  return {
    state: {
      status: 'completed',
      mode: 'replay',
      totalMessagesSeen: 0,
      uniqueChattersSeen: 0,
      peakMessagesPerMinute: 0,
      scTotalsByCurrency: {},
      eventsPersisted: 0,
      paidEventCount: 0,
    },
    rosterAppearances: [],
    notableEvents: [],
    ...overrides,
  };
}

function paidEvent(): NotableEvent {
  return {
    id: 'sc-1',
    eventType: 'superchat',
    authorDisplayName: 'viewer',
    authorPhotoUrl: null,
    authorChannel: null,
    isOwner: false,
    isModerator: false,
    message: 'nice',
    messageParts: null,
    stickerUrl: null,
    amountMicros: 1_000_000,
    currency: 'JPY',
    bodyBackgroundColor: null,
    tsEmitted: new Date('2026-08-31T00:00:00Z'),
    tsOffsetSeconds: 12,
  };
}

function modEvent(i: number): NotableEvent {
  return {
    ...paidEvent(),
    id: `mod-${i}`,
    eventType: 'moderator_message',
    isModerator: true,
    amountMicros: null,
    currency: null,
    tsOffsetSeconds: 600 + i,
  };
}

const scMonitor = () =>
  monitor({ buckets: [{ offsetSeconds: 0, scCount: 3, viewers: null }] });

describe('highlightsListLooksIncomplete', () => {
  it('is the screenshot case: chart has SC bars, list never arrived', () => {
    expect(highlightsListLooksIncomplete(null, scMonitor())).toBe(true);
  });

  it('retries when the ingest rollup counted events but the timeline is empty', () => {
    expect(
      highlightsListLooksIncomplete(highlights({ state: {
        ...highlights().state,
        eventsPersisted: 12,
      } }), monitor()),
    ).toBe(true);
  });

  it('retries when SC totals exist without any paid timeline rows', () => {
    expect(
      highlightsListLooksIncomplete(
        highlights({
          state: { ...highlights().state, scTotalsByCurrency: { JPY: 5_000_000 } },
        }),
        monitor(),
      ),
    ).toBe(true);
  });

  it('retries when the whole-stream paid count says rows exist but a short timeline has none', () => {
    expect(
      highlightsListLooksIncomplete(
        highlights({
          state: { ...highlights().state, paidEventCount: 3 },
          notableEvents: [modEvent(1)],
        }),
        monitor(),
      ),
    ).toBe(true);
  });

  it('does not treat viewer snapshots as chat-ingest evidence for a dropped bundle', () => {
    // Viewer series come from the worker's viewer poll, not chat ingest. An
    // archive with viewer samples and no chat_ingest_state row is the NORMAL
    // "never ingested" case, not a dropped read — retrying just gets null
    // again after a "Loading…" flash.
    expect(
      highlightsListLooksIncomplete(
        null,
        monitor({
          hasViewerSeries: true,
          viewerSamples: [{ offsetSeconds: 0, viewers: 1200 }],
        }),
      ),
    ).toBe(false);
  });

  it('does not retry ended archives with no ingest evidence', () => {
    expect(highlightsListLooksIncomplete(null, null)).toBe(false);
    expect(highlightsListLooksIncomplete(null, monitor())).toBe(false);
    expect(highlightsListLooksIncomplete(highlights(), monitor())).toBe(false);
  });

  it('is complete when the list matches the chart', () => {
    expect(
      highlightsListLooksIncomplete(
        highlights({
          state: { ...highlights().state, paidEventCount: 1 },
          notableEvents: [paidEvent()],
        }),
        monitor({ buckets: [{ offsetSeconds: 0, scCount: 1, viewers: null }] }),
      ),
    ).toBe(false);
  });

  it('is complete when every Super Chat predates the capped timeline window', () => {
    // The chart and the SC totals span the whole stream; the timeline is the
    // LATEST TIMELINE_LIMIT rows. A stream whose paid rows all aged out of
    // that window used to be flagged forever and refetched on every visit.
    const full = Array.from({ length: TIMELINE_LIMIT }, (_, i) => modEvent(i));
    expect(
      highlightsListLooksIncomplete(
        highlights({
          state: {
            ...highlights().state,
            paidEventCount: 3,
            scTotalsByCurrency: { JPY: 5_000_000 },
            eventsPersisted: 4_000,
          },
          notableEvents: full,
        }),
        scMonitor(),
      ),
    ).toBe(false);
  });

  it('retries when the chart counted paid rows the bundle never saw', () => {
    // Both read chat_event; a bundle whose whole-stream count is zero while
    // the chart shows bars is the stale half of a race.
    const full = Array.from({ length: TIMELINE_LIMIT }, (_, i) => modEvent(i));
    expect(
      highlightsListLooksIncomplete(
        highlights({
          state: { ...highlights().state, eventsPersisted: 4_000 },
          notableEvents: full,
        }),
        scMonitor(),
      ),
    ).toBe(true);
  });
});
