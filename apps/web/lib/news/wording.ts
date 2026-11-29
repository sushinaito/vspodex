import { NEWS_LOCALES, type NewsKind, type NewsText } from './kinds';
import { cleanNewsText } from './publish';

/**
 * Gemini copy review for /events: every new or changed title and summary is
 * reviewed before it is published (owner, 2026-10-09). The routine writes four
 * languages from X posts; the review makes them say the same thing, in natural
 * wording and the right script, and fills a missing language. It never adds
 * facts. The answer is used only if every language passes the publish rules.
 */
export const REVIEW_MODEL = 'gemini-3.8-flash';

export interface WordingDraft {
  kind: NewsKind;
  startsAt: string | null;
  endsAt: string | null;
  members: { slug: string; ja: string; en: string }[];
  title: NewsText;
  summary: NewsText;
  /** Languages the routine wrote just now; the others are older stored text. */
  fresh: { title: string[]; summary: string[] };
}

export interface Wording {
  title: NewsText;
  summary: NewsText;
}

const RULES = `You are the copy editor for the /events page of VspoDex, a fan site about VSPO! (ぶいすぽっ！), a Japanese VTuber group.
You receive one news item drafted from posts on X: its kind, its dates (UTC), its members with their Japanese (ja) and English (en) names, and a title and summary in up to four languages: ja (Japanese), en (English), zh-Hant (Traditional Chinese, Taiwan usage) and zh-Hans (Simplified Chinese, mainland usage).
Return the title and summary in all four languages:
- All four must state the same facts. "fresh" lists, per field, the languages just written from the source; the others may be older. Where they disagree, follow the fresh text, ja first, then en, then the other fresh languages. A field with no fresh language keeps its stored facts.
- Never add facts, dates, times, prices, places, names or claims that the draft does not contain. Do not drop facts it does contain, and keep each time's zone (JST, 日本時間) where the draft gives one.
- Write natural, concise, correctly spelled text for fans in each language. zh-Hans uses Simplified characters and mainland wording.
- zh-Hant（台灣繁體中文）：請寫成台灣粉絲自然會說的台灣繁體中文，不是把簡體字轉成繁體字。用台灣用語與全形標點（「」，。、），避免中國大陸用語，例如：
  视频/視頻→影片、信息→資訊或訊息、软件→軟體、网络→網路、鼠标→滑鼠（滑鼠墊，不是鼠標墊）、屏幕→螢幕、质量→品質、默认→預設、支持（功能）→支援、
  预售/预订→預購、手办→公仔或模型、官宣→正式公布、视频平台的博主/主播→實況主或 VTuber、打call→應援、售罄→售完、下单→下訂。
  時間寫「19:00（日本時間）」；成員名字照日文原名（例如 小森めと），作品、商品與活動名稱照原文放在「」內。
- Members: in ja, zh-Hant and zh-Hans write each member's Japanese name exactly as given, character for character (in zh-Hans too: 紡木こかげ stays 紡木こかげ, never 纺木こかげ); in en use the English name given.
- Chinese text uses Chinese grammar in its descriptive prose: never Japanese particles such as の or と joining the words of a sentence (write 的, 與/和), and Chinese punctuation (、，。). Example of descriptive prose, not an official title: 「甘結もかのマウスパッド」 is 「甘結もか的滑鼠墊」 in zh-Hant and 「甘結もか的鼠标垫」 in zh-Hans; the name keeps its own かな, only the particle changes. Member names and official product, event and stream titles are not prose: keep them exactly as written, particles included, in 「」 for ja and Chinese and in double quotes for en. Write the group as ぶいすぽっ！ in ja and VSPO! elsewhere.
- Fill any missing language by translating.
- Title at most 60 characters; summary at most 200. Plain text only: no links, URLs, hashtags, emoji or markup.
- Leave text that is already good unchanged.`;

const text = { type: 'OBJECT', properties: Object.fromEntries(NEWS_LOCALES.map((l) => [l, { type: 'STRING' }])), required: [...NEWS_LOCALES] };

/** The generateContent body for one draft: the draft as JSON, strict JSON back, temperature 0. */
export function reviewRequest(draft: WordingDraft): unknown {
  return {
    systemInstruction: { parts: [{ text: RULES }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(draft) }] }],
    generationConfig: {
      temperature: 0,
      // Thinking counts against the output cap: default thinking (1.3k–3.8k tokens) truncated about
      // one answer in eight at 4,096. Low thinking mangled names; medium (0.7k–3.1k thoughts, 7–22 s)
      // got every probe right. 8,192 is a ceiling with room for medium thinking.
      thinkingConfig: { thinkingLevel: 'medium' },
      maxOutputTokens: 8192,
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { title: text, summary: text }, required: ['title', 'summary'] },
    },
  };
}

/** The reviewed wording if every language is present and passes the publish rules; throws otherwise. */
export function checkWording(value: unknown): Wording {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const out: Partial<Wording> = {};
  for (const [field, max] of [['title', 80], ['summary', 280]] as const) {
    const raw = v[field];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`review: ${field} missing`);
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.some(([, s]) => typeof s !== 'string')) throw new Error(`review: ${field} not text`);
    const errors: string[] = [];
    const clean = cleanNewsText(Object.fromEntries(entries) as Record<string, string>, field, max, errors);
    if (errors.length) throw new Error(`review: ${errors.join('; ')}`);
    if (NEWS_LOCALES.some((l) => !clean[l])) throw new Error(`review: ${field} lacks a language`);
    out[field] = clean;
  }
  return out as Wording;
}

/**
 * The languages of a field whose text the review follows, with the prompt's precedence: fresh ja,
 * else fresh en, else the other fresh languages; a field with no fresh language keeps its stored text.
 */
function authority(draft: WordingDraft, field: 'title' | 'summary'): string[] {
  const fresh = draft.fresh[field].filter((l) => draft[field][l as keyof NewsText]);
  if (fresh.includes('ja')) return ['ja'];
  if (fresh.includes('en')) return ['en'];
  return fresh.length ? fresh : Object.keys(draft[field]);
}

/**
 * Throws when the review dropped or altered a member's Japanese name that the draft used: every
 * member named in the text a field follows (see authority) must appear verbatim in that field's
 * ja, zh-Hant and zh-Hans text. A model can otherwise "simplify" 紡 to 纺 or garble a name. An older
 * stored translation that a fresh rewrite contradicts imposes nothing.
 */
export function checkNames(draft: WordingDraft, reviewed: Wording): void {
  for (const field of ['title', 'summary'] as const) {
    const sent = authority(draft, field).map((l) => draft[field][l as keyof NewsText] ?? '').join('\n');
    for (const member of draft.members) {
      if (!member.ja || !sent.includes(member.ja)) continue;
      for (const locale of ['ja', 'zh-Hant', 'zh-Hans'] as const) {
        if (!reviewed[field][locale]?.includes(member.ja)) throw new Error(`review: ${field}.${locale} lost the name ${member.ja}`);
      }
    }
  }
}

/** The JSON a generateContent answer holds; throws on a blocked, empty, unfinished or non-JSON one. */
export function answerOf(response: unknown): unknown {
  const r = (response && typeof response === 'object' ? response : {}) as {
    candidates?: { content?: { parts?: { text?: unknown }[] }; finishReason?: unknown }[];
  };
  const candidate = r.candidates?.[0];
  const answer = candidate?.content?.parts?.map((p) => (typeof p.text === 'string' ? p.text : '')).join('');
  if (!answer) throw new Error('review: no answer');
  // Anything but STOP (MAX_TOKENS, SAFETY, ...) means the model stopped early: the text may be incomplete.
  if (candidate?.finishReason !== 'STOP') throw new Error(`review: the model did not finish (${String(candidate?.finishReason)})`);
  return JSON.parse(answer);
}

/** The wording from a generateContent answer; throws on a blocked, empty, non-JSON or rule-breaking one. */
export function reviewedWording(response: unknown): Wording {
  return checkWording(answerOf(response));
}
