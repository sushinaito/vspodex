import { describe, expect, it } from 'vitest';
import { REVIEW_MODEL, checkNames, reviewRequest, reviewedWording, type WordingDraft } from './wording';

// Gemini reviews every new or changed wording before it is published.
// Failure modes: the request leaks more than the draft or asks for free text;
// the answer drops a language, adds a link or markup, runs over the limits,
// is blocked, or is not JSON. Expected: a strict JSON request, and an answer
// that is used only when every language passes the publish rules.
const draft: WordingDraft = {
  kind: 'merch',
  startsAt: '2026-10-13T10:00:00Z',
  endsAt: null,
  members: [{ slug: 'komori-met', ja: '小森めと', en: 'Komori Met' }],
  title: { ja: 'VSPO! LOOK CLIP第7弾「会議です！TEE」10/13発売', en: 'VSPO! LOOK CLIP vol.7 "Kaigi desu! TEE" on sale 10/13' },
  summary: { ja: '10月13日19:00から販売。', en: 'On sale from 19:00 JST on Oct 13.' },
  fresh: { title: ['en', 'ja'], summary: ['en', 'ja'] },
};
const answer = (value: unknown) => ({ candidates: [{ content: { parts: [{ text: typeof value === 'string' ? value : JSON.stringify(value) }] }, finishReason: 'STOP' }] });
const full = {
  title: { ja: 'VSPO! LOOK CLIP第7弾「会議です！TEE」10/13発売', en: 'VSPO! LOOK CLIP Vol. 7 "Kaigi desu! TEE" on sale Oct 13', 'zh-Hant': 'VSPO! LOOK CLIP第7彈「會議です！TEE」10/13開賣', 'zh-Hans': 'VSPO! LOOK CLIP第7弹「会议です！TEE」10/13开卖' },
  summary: { ja: '10月13日19:00から販売。', en: 'On sale from 19:00 JST on Oct 13.', 'zh-Hant': '10月13日19:00開賣。', 'zh-Hans': '10月13日19:00开卖。' },
};

describe('reviewRequest', () => {
  it('sends only the draft, at temperature 0, and asks for JSON in all four languages', () => {
    const body = reviewRequest(draft) as {
      systemInstruction: { parts: { text: string }[] };
      contents: { parts: { text: string }[] }[];
      generationConfig: { temperature: number; responseMimeType: string; responseSchema: { required: string[] } };
    };
    expect(REVIEW_MODEL).toBe('gemini-3.8-flash');
    expect(JSON.parse(body.contents[0]!.parts[0]!.text)).toEqual(draft);
    expect(body.generationConfig).toMatchObject({ temperature: 0, responseMimeType: 'application/json', responseSchema: { required: ['title', 'summary'] } });
    // Thinking tokens count against maxOutputTokens: with default thinking (1.3k–3.8k tokens) and a
    // 4,096 cap, about one review in eight came back as truncated JSON on staging (2026-10-09). Low
    // thinking was fast but mangled names (甘結もか → 甘結も家) and kept Japanese の in Chinese;
    // medium used 0.7k–3.1k thoughts and got all six probes right, well inside 8,192.
    expect(body.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'medium' } });
    expect((body.generationConfig as unknown as { maxOutputTokens: number }).maxOutputTokens).toBe(8192);
    const rules = body.systemInstruction.parts[0]!.text;
    for (const word of ['ja', 'en', 'zh-Hant', 'zh-Hans', 'Never add']) expect(rules).toContain(word);
    // Owner, 2026-10-09: zh-Hant must read as Taiwan Chinese, not converted mainland Chinese — the
    // same standard as the subtitle translator ("自然台灣繁體中文"). The rules say so in Chinese and
    // name the mainland words to replace.
    for (const rule of ['台灣', '不是把簡體字轉成繁體字', '影片', '資訊', '軟體', '網路', '滑鼠', '預購', '公仔', '日本時間']) expect(rules).toContain(rule);
    // A live probe kept Japanese の inside Chinese sentences and simplified a member's kanji (紡→纺).
    for (const rule of ['character for character', 'の', '紡木こかげ']) expect(rules).toContain(rule);
    // The particle rule is for descriptive prose only: an official title keeps its の (GPT-6 Pro, PR #1439).
    for (const rule of ['descriptive prose', 'particles included', 'not an official title']) expect(rules).toContain(rule);
    // The guard and the prompt share one precedence when fresh languages disagree.
    expect(rules).toContain('ja first, then en');
  });
});

describe('checkNames', () => {
  // A live review rewrote 紡木こかげ as 纺木こかげ and 甘結もか as 甘結も家. Member names must survive verbatim.
  const named: WordingDraft = { ...draft, members: [{ slug: 'tsumugi-kokage', ja: '紡木こかげ', en: 'Tsumugi Kokage' }],
    title: { ja: 'GiGO 紡木こかげ フィギュア 発売延期', en: 'GiGO Tsumugi Kokage figure delayed' } };
  const reviewed = (zhHans: string) => ({
    title: { ja: 'GiGO 紡木こかげ フィギュア 発売延期', en: 'GiGO Tsumugi Kokage figure delayed', 'zh-Hant': 'GiGO 紡木こかげ 模型延期發售', 'zh-Hans': zhHans },
    summary: full.summary,
  });

  it("refuses a review that changed a member's name in a Japanese or Chinese text", () => {
    expect(() => checkNames(named, reviewed('GiGO 纺木こかげ 手办延期发售'))).toThrow(/紡木こかげ/);
  });

  it('accepts names kept verbatim, and asks nothing of a member the draft never names', () => {
    expect(() => checkNames(named, reviewed('GiGO 紡木こかげ 手办延期发售'))).not.toThrow();
    expect(() => checkNames({ ...named, title: { en: 'GiGO figure delayed' } }, reviewed('GiGO 手办延期发售'))).not.toThrow();
  });

  // The names a field must keep come from the text the review follows: the fresh languages, ja first.
  // An older stored translation must not demand a name that a fresh rewrite dropped (GPT-6 Pro, PR #1439).
  const generic = {
    title: { ja: 'GiGO フィギュア第2弾 発売延期', en: 'GiGO second-wave figures delayed', 'zh-Hant': 'GiGO 第二彈模型延期發售', 'zh-Hans': 'GiGO 第二弹手办延期发售' },
    summary: { ja: '紡木こかげのフィギュアを含む第2弾の発売が延期されました。', en: 'The second wave, including Tsumugi Kokage, is delayed.', 'zh-Hant': '包含紡木こかげ模型的第二彈延期發售。', 'zh-Hans': '包含紡木こかげ手办的第二弹延期发售。' },
  };
  const stored = { ...named,
    title: { ...generic.title, 'zh-Hant': 'GiGO 紡木こかげ 模型延期發售', 'zh-Hans': 'GiGO 紡木こかげ 手办延期发售' },
    summary: generic.summary };

  it('follows a fresh title that drops a name, even though an older translation still has it', () => {
    expect(() => checkNames({ ...stored, fresh: { title: ['en', 'ja'], summary: [] } }, generic)).not.toThrow();
  });

  it('follows a fresh summary that drops a name, even though an older translation still has it', () => {
    const draft = { ...stored, title: { ...named.title, ...{ 'zh-Hant': 'GiGO 紡木こかげ 模型延期發售', 'zh-Hans': 'GiGO 紡木こかげ 手办延期发售' } },
      summary: { ...generic.summary, ja: '第2弾の発売が延期されました。', en: 'The second wave is delayed.' }, fresh: { title: [], summary: ['en', 'ja'] } };
    const out = { title: { ...draft.title }, summary: { ja: '第2弾の発売が延期されました。', en: 'The second wave is delayed.', 'zh-Hant': '第二彈延期發售。', 'zh-Hans': '第二弹延期发售。' } };
    expect(() => checkNames(draft, out)).not.toThrow();
    // The title was not rewritten, so its stored languages still decide: dropping the name there is refused.
    expect(() => checkNames(draft, { ...out, title: generic.title })).toThrow(/title\.ja lost the name 紡木こかげ/);
  });

  it('lets fresh ja decide when fresh languages disagree, as the prompt does', () => {
    const draft = { ...stored, title: { ...generic.title, 'zh-Hant': 'GiGO 紡木こかげ 模型延期發售' }, fresh: { title: ['ja', 'zh-Hant'], summary: [] } };
    expect(() => checkNames(draft, generic)).not.toThrow();
    const namedJa = { ...draft, title: { ...draft.title, ja: 'GiGO 紡木こかげ フィギュア 発売延期', 'zh-Hant': 'GiGO 第二彈模型延期發售' } };
    expect(() => checkNames(namedJa, generic)).toThrow(/title\.ja lost the name 紡木こかげ/);
  });
});

describe('reviewedWording', () => {
  it('returns the reviewed title and summary in all four languages', () => {
    expect(reviewedWording(answer(full))).toEqual(full);
  });

  it('refuses an answer that drops a language, adds a link or markup, or runs long', () => {
    const three = Object.fromEntries(Object.entries(full.title).filter(([locale]) => locale !== 'zh-Hans'));
    for (const bad of [
      { ...full, title: three },
      { ...full, summary: { ...full.summary, en: 'Buy at https://store.vspo.jp' } },
      { ...full, title: { ...full.title, en: '<b>VSPO!</b>' } },
      { ...full, title: { ...full.title, ja: 'あ'.repeat(81) } },
      { ...full, summary: { ...full.summary, 'zh-Hant': '字'.repeat(281) } },
      { title: full.title },
    ]) expect(() => reviewedWording(answer(bad)), JSON.stringify(bad).slice(0, 80)).toThrow();
  });

  it('refuses an answer the model did not finish, even when it parses', () => {
    // MAX_TOKENS (or SAFETY, RECITATION, ...) means the model stopped early: the text cannot be trusted as complete.
    const cut = { candidates: [{ content: { parts: [{ text: JSON.stringify(full) }] }, finishReason: 'MAX_TOKENS' }] };
    expect(() => reviewedWording(cut)).toThrow(/did not finish/);
    expect(() => reviewedWording({ candidates: [{ content: { parts: [{ text: JSON.stringify(full) }] } }] })).toThrow(/did not finish/);
  });

  it('refuses a blocked, empty or non-JSON answer', () => {
    expect(() => reviewedWording({ candidates: [], promptFeedback: { blockReason: 'OTHER' } })).toThrow();
    expect(() => reviewedWording(answer('not json'))).toThrow();
    expect(() => reviewedWording(null)).toThrow();
  });
});
