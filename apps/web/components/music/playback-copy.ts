import type { Locale } from '@/lib/i18n';
import type { PlaybackFailure, PlaybackPhase } from './playback-engine';

// A small, typed dictionary local to the transport feature. Every new phase and
// failure is translated together; no English-only fallback on localized pages.
interface Copy {
  phase: Record<PlaybackPhase, string>;
  failure: Record<Exclude<PlaybackFailure, null>, string>;
  retry: string;
  open: string;
  embedUnavailable: string;
}
const COPY: Record<Locale, Copy> = {
  en: {
    phase: { paused: 'Paused', loading: 'Starting playback…', playing: 'Playing', buffering: 'Buffering…', ended: 'Finished', blocked: 'Playback needs your action', error: 'Playback interrupted' },
    failure: { autoplay: 'The browser blocked playback. Press Play again, or open the video on YouTube.', startup: 'The player did not start. Retry, or open the video on YouTube.', interrupted: 'Playback stopped responding. Your position is preserved. Retry to continue.', unavailable: 'This video could not be loaded. Retry or open the original video.', seek: 'The player did not confirm the requested position. Retry to continue.', pause: 'The player could not confirm Pause and was stopped safely. Press Play to restart.' },
    retry: 'Retry playback', open: 'Open original video',
    embedUnavailable: 'YouTube could not play this video here. Show the player for details, or open the original video.',
  },
  'zh-Hant': {
    phase: { paused: '已暫停', loading: '正在開始播放…', playing: '播放中', buffering: '緩衝中…', ended: '播放完畢', blocked: '請手動開始播放', error: '播放已中斷' },
    failure: { autoplay: '瀏覽器已阻擋播放。請再按一次播放，或前往 YouTube 開啟影片。', startup: '播放器未能開始播放。請重試，或前往 YouTube 開啟影片。', interrupted: '播放暫時沒有回應，已保留播放位置。請重試以繼續。', unavailable: '未能載入此影片。請重試，或開啟原始影片。', seek: '播放器未能確認指定的播放位置。請重試以繼續。', pause: '播放器未能確認暫停，已安全停止。請按播放以重新開始。' },
    retry: '重試播放', open: '開啟原始影片',
    embedUnavailable: 'YouTube 未能在此播放影片。可顯示播放器查看原因，或開啟原始影片。',
  },
  'zh-Hans': {
    phase: { paused: '已暂停', loading: '正在开始播放…', playing: '播放中', buffering: '缓冲中…', ended: '播放完毕', blocked: '请手动开始播放', error: '播放已中断' },
    failure: { autoplay: '浏览器已阻止播放。请再次按播放，或前往 YouTube 打开视频。', startup: '播放器未能开始播放。请重试，或前往 YouTube 打开视频。', interrupted: '播放暂时没有响应，已保留播放位置。请重试以继续。', unavailable: '未能加载此视频。请重试，或打开原始视频。', seek: '播放器未能确认指定的播放位置。请重试以继续。', pause: '播放器未能确认暂停，已安全停止。请按播放以重新开始。' },
    retry: '重试播放', open: '打开原始视频',
    embedUnavailable: 'YouTube 未能在此播放视频。可显示播放器查看原因，或打开原始视频。',
  },
  ja: {
    phase: { paused: '一時停止中', loading: '再生を開始しています…', playing: '再生中', buffering: '読み込み中…', ended: '再生終了', blocked: '再生操作が必要です', error: '再生が中断されました' },
    failure: { autoplay: 'ブラウザが再生をブロックしました。もう一度再生を押すか、YouTube で動画を開いてください。', startup: '再生を開始できませんでした。再試行するか、YouTube で動画を開いてください。', interrupted: 'プレーヤーの応答が止まりました。再生位置は保存されています。再試行してください。', unavailable: '動画を読み込めませんでした。再試行するか、元の動画を開いてください。', seek: '指定した再生位置を確認できませんでした。再試行してください。', pause: '一時停止を確認できなかったため、安全に停止しました。再生を押すと再開します。' },
    retry: '再生を再試行', open: '元の動画を開く',
    embedUnavailable: 'YouTube でこの動画を再生できませんでした。プレーヤーで詳細を確認するか、元の動画を開いてください。',
  },
};
export function playbackCopy(locale: Locale): Copy { return COPY[locale]; }
