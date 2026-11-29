import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MonitorSeries } from '@/lib/chat/highlights-shared';
import { ChatHighlightsPanel } from './_chat-highlights-panel';

const monitorWithSc: MonitorSeries = {
  durationSeconds: 3600,
  bucketSeconds: 60,
  buckets: [
    { offsetSeconds: 0, scCount: 0, viewers: null },
    { offsetSeconds: 60, scCount: 2, viewers: null },
  ],
  viewerSamples: [{ offsetSeconds: 0, viewers: 1200 }],
  hasViewerSeries: true,
};

function render(overrides: Partial<Parameters<typeof ChatHighlightsPanel>[0]> = {}) {
  return renderToStaticMarkup(
    <ChatHighlightsPanel
      data={null}
      monitor={monitorWithSc}
      platform="youtube"
      platformVideoId="oYirzOgu20g"
      locale="zh-Hant"
      streamStatus="ended"
      actualStartAtIso="2026-08-31T00:00:00.000Z"
      actualEndAtIso="2026-08-31T03:12:00.000Z"
      {...overrides}
    />,
  );
}

describe('ChatHighlightsPanel first paint', () => {
  it('keeps the monitor panel visible when the list bundle missed the slot deadline', () => {
    const html = render();
    expect(html).toContain('直播監測');
    expect(html).toContain('統計');
    // Default tab is stats, so the truncated list must not flash the
    // "no Super Chats" empty copy on first paint (the screenshot bug).
    expect(html).not.toContain('此直播沒有 Super Chat 紀錄。');
    expect(html).not.toContain('此直播沒有版主或成員留言紀錄。');
  });

  it('does not hide the panel for an ended stream that only has a viewer chart', () => {
    const html = render({
      monitor: {
        ...monitorWithSc,
        buckets: [{ offsetSeconds: 0, scCount: 0, viewers: null }],
      },
    });
    expect(html).toContain('直播監測');
    expect(html).not.toContain('此直播尚未收錄聊天紀錄');
  });
});


it('draws recorded outage bridges but keeps intentional display decimation continuous',()=>{
  const sample=(breakBefore:boolean)=>({offsetSeconds:1800,viewers:400,...(breakBefore?{breakBefore}: {})});
  const series={...monitorWithSc,viewerGapsVerified:true as const,viewerSamples:[{offsetSeconds:0,viewers:500,breakBefore:false},sample(false)]};
  expect(render({monitor:series})).not.toContain('ts-chat-hl__chart-bridge');
  expect(render({monitor:{...series,viewerSamples:[series.viewerSamples[0]!,sample(true)]}})).toContain('ts-chat-hl__chart-bridge');
});

it('explains fragmented history without drawing a fabricated viewer line',()=>{
 const html=render({monitor:{...monitorWithSc,viewerSamples:[],hasViewerSeries:false,viewerHistoryFragmented:true}});
 expect(html).toContain('觀眾記錄中斷過多，無法準確顯示曲線。');
 expect(html).not.toContain('ts-chat-hl__chart-bridge');
});


it('keeps collaborators reachable while a live stream has no monitor or chat data yet', () => {
  const html = render({
    data: null,
    monitor: null,
    streamStatus: 'live',
    collaborators: [{
      rawName: 'Guest', reviewStatus: 'approved', external: null,
      channel: { id: 'guest', slug: 'guest', displayName: 'Guest', avatarUrl: null },
      relatedStream: { platform: 'youtube', platformVideoId: 'guest-stream', status: 'live' },
    }],
  });
  expect(html).toContain('合作成員');
  expect(html).toContain('直播監測');
});
