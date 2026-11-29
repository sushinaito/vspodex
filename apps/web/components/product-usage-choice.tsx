'use client';
import { useSyncExternalStore } from 'react';
import type { Locale } from '@/lib/i18n';
import {
  USAGE_PREFERENCE_EVENT,
  getUsagePreferenceError,
  setUsageOptedOut,
  usageOptedOut,
} from '@/lib/usage/client';
const copy = {
  en: {
    title: 'Product usage measurement',
    body: 'We measure daily feature use to improve VspoDex. Anonymous browser IDs rotate daily; signed-in activity can be compared across days. We keep compact summaries for 31 calendar dates, cleaned up on the next collection day, without note text, search text, or video IDs. Do Not Track and Global Privacy Control disable collection. You can also turn it off for this browser.',
    on: 'Measurement is enabled for this browser.',
    off: 'Measurement is disabled for this browser.',
    disable: 'Turn off usage measurement',
    enable: 'Allow usage measurement',
    error:
      'Measurement is paused in this tab. Your preference could not be saved for other tabs or future visits. Please retry saving it.',
    retry: 'Retry saving preference',
  },
  ja: {
    title: '機能の利用状況の計測',
    body: 'VspoDexの改善のため、機能の日別利用状況を計測します。匿名ブラウザーのIDは毎日変わり、ログイン中の利用は日をまたいで集計されます。要約は31日分を保持し、次の計測日に削除します。メモ本文、検索語、動画IDは保存しません。Do Not TrackとGlobal Privacy Controlが有効な場合は計測しません。このブラウザーで計測を無効にすることもできます。',
    on: 'このブラウザーの計測は有効です。',
    off: 'このブラウザーの計測は無効です。',
    disable: '利用状況の計測を無効にする',
    enable: '利用状況の計測を許可する',
    error:
      'このタブでは計測を停止しています。他のタブや次回の訪問に適用する設定を保存できませんでした。保存を再試行してください。',
    retry: '設定の保存を再試行する',
  },
  'zh-Hant': {
    title: '功能使用統計',
    body: '我們統計每日功能使用情況，以改善 VspoDex。匿名瀏覽器識別碼每天更換；登入後的使用情況可跨日統計。我們保留31個日曆日的摘要，於下一個收集日清理，不儲存筆記內容、搜尋文字或影片識別碼。啟用 Do Not Track 或 Global Privacy Control 時不會收集。你也可以關閉此瀏覽器的統計。',
    on: '此瀏覽器已啟用使用統計。',
    off: '此瀏覽器已停用使用統計。',
    disable: '關閉使用統計',
    enable: '允許使用統計',
    error: '此分頁已暫停統計。無法儲存設定以套用至其他分頁或之後的瀏覽，請重試儲存。',
    retry: '重試儲存設定',
  },
  'zh-Hans': {
    title: '功能使用统计',
    body: '我们统计每日功能使用情况，以改善 VspoDex。匿名浏览器标识码每天更换；登录后的使用情况可跨日统计。我们保留31个日历日的摘要，于下一个收集日清理，不存储笔记内容、搜索文字或视频标识码。启用 Do Not Track 或 Global Privacy Control 时不会收集。你也可以关闭此浏览器的统计。',
    on: '此浏览器已启用使用统计。',
    off: '此浏览器已停用使用统计。',
    disable: '关闭使用统计',
    enable: '允许使用统计',
    error: '此标签页已暂停统计。无法保存设置以应用至其他标签页或之后的浏览，请重试保存。',
    retry: '重试保存设置',
  },
} satisfies Record<
  Locale,
  Record<'title' | 'body' | 'on' | 'off' | 'disable' | 'enable' | 'error' | 'retry', string>
>;
export function ProductUsageChoice({ locale }: { locale: Locale }) {
  const text = copy[locale];
  const browserCopy = {
    en: 'We count daily visitors and feature use to improve VspoDex. Visits count even without using a feature. Browser IDs rotate daily, including for signed-in visitors. Account IDs, note text, search text and video IDs are not sent. Compact summaries are kept for 31 calendar dates and cleaned up on the next collection day. Do Not Track, Global Privacy Control and the choice below disable visitor and feature measurement. Cloudflare also provides separate, cookie-free page traffic and performance analytics.',
    ja: 'VspoDexの改善のため、日別の訪問者数と機能の利用状況を計測します。機能を使わないページ閲覧も対象です。ログイン中もブラウザーIDは毎日変わります。アカウントID、メモ本文、検索語、動画IDは送信しません。要約は31日分を保持し、次の計測日に削除します。Do Not Track、Global Privacy Control、または以下の設定で訪問者数と機能の計測を無効にできます。別途、CloudflareによるCookieを使わないページ閲覧・性能の統計があります。',
    'zh-Hant': '我們統計每日訪客與功能使用情況，以改善 VspoDex。未使用功能的頁面瀏覽亦會計入。瀏覽器識別碼每天更換，登入時亦同。不傳送帳戶識別碼、筆記內容、搜尋文字或影片識別碼。摘要保留31個日曆日，於下一個收集日清理。Do Not Track、Global Privacy Control 或下方設定可停用訪客與功能統計。另外，Cloudflare 提供不使用 Cookie 的頁面流量與效能統計。',
    'zh-Hans': '我们统计每日访客与功能使用情况，以改善 VspoDex。未使用功能的页面浏览也会计入。浏览器标识码每天更换，登录时亦同。不传送账户标识码、笔记内容、搜索文字或视频标识码。摘要保留31个日历日，于下一个收集日清理。Do Not Track、Global Privacy Control 或下方设置可停用访客与功能统计。另外，Cloudflare 提供不使用 Cookie 的页面流量与性能统计。',
  };
  const off = useSyncExternalStore(subscribe, usageOptedOut, () => null);
  const error = useSyncExternalStore(subscribe, getUsagePreferenceError, () => null);
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{text.title}</h2>
      <p>{process.env.NEXT_PUBLIC_USAGE_IDENTITY_MODE === 'browser' ? browserCopy[locale] : text.body}</p>
      {off !== null && (
        <>
          <p role="status">{error !== null ? text.error : off ? text.off : text.on}</p>
          <button
            className="ts-btn ts-btn--ghost"
            onClick={() => {
              void setUsageOptedOut(error ?? !off);
            }}
          >
            {error !== null ? text.retry : off ? text.enable : text.disable}
          </button>
        </>
      )}
    </section>
  );
}
function subscribe(onChange: () => void) {
  window.addEventListener(USAGE_PREFERENCE_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(USAGE_PREFERENCE_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}
