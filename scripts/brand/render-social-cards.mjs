// Optional asset authoring with the workspace dependencies, Chromium and Noto Sans CJK.
// npm install --prefix /tmp/vspodex-cards playwright-core
// NODE_PATH=/tmp/vspodex-cards/node_modules CHROMIUM=/usr/bin/chromium node scripts/brand/render-social-cards.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const sharp = createRequire(web.resolve('next/package.json'))('sharp');
const brand = fileURLToPath(new URL('../../apps/web/public/brand/', import.meta.url));
const mark = 'data:image/png;base64,' + readFileSync(join(brand, 'vspodex-mark-192.png')).toString('base64');
const cards = {
  en: {
    badge: 'Unofficial VSPO! fan dashboard', title: ['VSPO! streams, schedules', 'and clips in one place.'],
    summary: ['YouTube & Twitch live status, multiview and hourly news.', 'Browse clips from channels reviewed by VspoDex.'],
    tiles: [['Live schedule', 'YouTube + Twitch'], ['Multiview', 'Up to 9 streams'], ['Hourly news', 'Events & birthdays'], ['Clips & music', 'Browse by member']],
    language: 'English',
  },
  ja: {
    badge: 'ぶいすぽっ！ 非公式ファンサイト', title: ['ぶいすぽっ！配信予定も', '切り抜きも、ひとつに。'],
    summary: ['YouTube・Twitch の配信状況、多視点視聴、最新ニュース。', 'VspoDex が確認したチャンネルの切り抜きを掲載しています。'],
    tiles: [['配信予定・状況', 'YouTube・Twitch'], ['多視点視聴', '最大 9 枠'], ['ニュース・予定', 'イベント・誕生日'], ['切り抜き・音楽', 'メンバー別に表示']],
    language: '日本語',
  },
  'zh-Hant': {
    badge: 'ぶいすぽっ！非官方粉絲站', title: ['ぶいすぽっ！直播與', 'AI 中文字幕一站看齊'],
    summary: ['整合 YouTube 與 Twitch 開播資訊、時間表及多視角同看。', '收錄 AI 中文字幕、每小時更新的新聞與經審核頻道的剪輯。'],
    tiles: [['直播與時間表', 'YouTube 與 Twitch'], ['AI 繁中字幕', '個人雜談存檔'], ['每小時活動情報', '周邊、聯動、生日'], ['多視角與剪輯', '最多 9 個畫面']],
    language: '繁體中文',
  },
};

function markup(locale, card) {
  return `<!doctype html><html lang="${locale}"><meta charset="utf-8"><style>
  * { box-sizing: border-box }
  body { margin:0; width:1200px; height:630px; overflow:hidden; padding:54px 60px;
    font-family:Arial,"Noto Sans CJK JP","Noto Sans CJK TC",sans-serif; color:#f7f4fb;
    background:radial-gradient(ellipse at 92% 34%,#272137,transparent 64%),linear-gradient(132deg,#0b0a10 25%,#15111e) }
  html:lang(zh-Hant) body { font-family:Arial,"Noto Sans CJK TC",sans-serif }
  body:before { content:""; position:absolute; inset:0 0 auto; height:5px; background:linear-gradient(90deg,#e93975,#b998e7,#866bd0) }
  header,footer,.panel-top,.tiles div { display:flex; align-items:center }
  header { gap:16px; height:58px }
  header img { width:54px; height:54px }
  strong { font-size:42px; letter-spacing:-2px }
  .badge,.live,.tag { border:1px solid #4b3d5f; border-radius:30px; padding:7px 13px; color:#d1c1e4; background:#211b2b; font-size:13px }
  .badge { text-transform:uppercase; font-weight:700; letter-spacing:.65px }
  h1 { margin:40px 0 24px; font-size:50px; letter-spacing:-1.8px; line-height:1.18 }
  p { color:#c6bbd4; font-size:21px; line-height:1.6; margin:0 }
  html:not(:lang(en)) p { font-size:19px }
  footer { position:absolute; left:60px; bottom:50px; width:640px; padding-top:23px; border-top:1px solid #342a40; gap:8px }
  .domain { margin-right:auto; color:#be9be0; font-weight:bold; font-size:22px }
  .domain:before,.live:before { content:""; display:inline-block; width:9px; height:9px; margin-right:8px; border-radius:50%; background:#ef3873 }
  .tag { border-radius:8px; padding:7px 11px }
  aside { position:absolute; right:60px; top:54px; width:406px; height:526px; padding:20px; border:1px solid #51415f;
    background:linear-gradient(150deg,#1a1523,#100e16); border-radius:24px; display:flex; flex-direction:column; gap:14px }
  .panel-top { justify-content:space-between; color:#725f8a; letter-spacing:4px }
  .live { letter-spacing:0; color:#ff92b4; border-color:#763552; background:#331623 }
  .screen { height:205px; flex-shrink:0; display:grid; place-items:center; border-radius:17px; border:1px solid #4e3d60;
    background:repeating-radial-gradient(circle at center,transparent 0 44px,#8570992b 45px,transparent 46px 67px),radial-gradient(circle at center,#3a2c4c,#1e1729) }
  .screen img { width:132px; height:132px }
  .tiles { display:grid; grid-template-columns:1fr 1fr; grid-template-rows:1fr 1fr; gap:9px; flex:1 }
  .tiles div { flex-direction:column; align-items:flex-start; justify-content:center; gap:8px; border:1px solid #352c40; border-radius:13px; padding:13px; background:#1b1721 }
  .tiles div:first-child { background:#2a2032; border-color:#725985 }
  b { font-size:17px }
  small { font-size:13px; color:#c4b8d1 }
  </style><header><img src="${mark}"><strong>VspoDex</strong><span class="badge">${card.badge}</span></header>
  <h1>${card.title.join('<br>')}</h1><p>${card.summary.join('<br>')}</p>
  <footer><span class="domain">www.vspodex.app</span>${['YouTube','Twitch',card.language].map(label => `<span class="tag">${label}</span>`).join('')}</footer>
  <aside><div class="panel-top"><span>●●●</span><span class="live">LIVE · YouTube + Twitch</span></div><div class="screen"><img src="${mark}"></div>
  <section class="tiles">${card.tiles.map(([heading, detail]) => `<div><b>${heading}</b><small>${detail}</small></div>`).join('')}</section></aside></html>`;
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  for (const [locale, card] of Object.entries(cards)) {
    await page.setContent(markup(locale, card));
    await page.evaluate(() => document.fonts.ready);
    const screenshot = await page.screenshot();
    await sharp(screenshot).png({ palette: true, colours: 256, compressionLevel: 9 })
      .toFile(join(brand, `og-${locale}.png`));
  }
} finally {
  await browser.close();
}
