/**
 * Reviewer provider tools on the corrections endpoint.
 *
 * - twitchLookup: a bounded, read-only Twitch Helix lookup (users, current
 *   broadcast and the channel's last category by login, one video by id, or the
 *   live streams of a category whose titles name the host: co-streams). The old Cursor reviewers had Helix
 *   access; the cloud reviewer has no Twitch credentials, so the worker's app
 *   credentials answer for it. Every field is validated and the whole answer
 *   fits the dispatcher's acknowledgment; anything else is a small provider_error.
 * - alert: one deduplicated message to the reviewer's own webhook
 *   (REVIEW_ALERT_WEBHOOK_URL, never the stream-announcement webhook), with
 *   mentions disabled, confirmed by Discord (wait=true). No retry.
 *
 * Every lookup and alert is reserved durably (D1) before any outbound call, so
 * worker restarts never reset the hourly, daily or per-key bounds; a
 * reservation is kept whatever the call does. Without a reservation store the
 * tools are unavailable.
 */
import { createHash } from 'node:crypto';
import { ReservationUnknown } from './errors';
export type ProviderReservation = { status: 'reserved' | 'duplicate' | 'limit' };
export interface ProviderToolOptions {
  twitch: { clientId: string; clientSecret: string } | null;
  alertWebhookUrl?: string | null;
  reserve: ((input: { kind: 'lookup' | 'alert'; key: string }) => Promise<ProviderReservation>) | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}
const HELIX = 'https://api.twitch.tv/helix/';
const LOGIN = /^[A-Za-z0-9_]{1,25}$/, NUMERIC = /^[0-9]{1,32}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/, DURATION = /^(?:\d{1,4}h)?(?:\d{1,2}m)?(?:\d{1,2}s)?$/;
const RESPONSE_MAX_BYTES = 65536, ACK_MAX_BYTES = 1900;
/** Co-streams: a page of 100 live streams is about 52 KB of JSON (Apex, Japanese, Oct 14); at most three pages are read,
 * and at most three matching streams fit the acknowledgment. */
const STREAM_PAGE_MAX_BYTES = 196608, COSTREAM_PAGES = 3, COSTREAMS_SHOWN = 3;
export interface CostreamQuery { game: string; names: string[]; language: 'ja' | 'en' }
const fold = (s: string) => s.normalize('NFKC').toLowerCase();
const codePoints = (s: string) => [...s].length;
/** A character that continues a word: any letter, mark, digit or "_", except Japanese and Chinese ones. Those scripts
 * have no spaces, so a name followed by an honorific or a particle (Noahさん, Noahと, noah君) ends there. */
const WORD = String.raw`(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー])[\p{L}\p{M}\p{N}_])`;
const KANA = /^[\p{Script=Hiragana}\p{Script=Katakana}ー]$/u, HAN = /^[\p{Script=Han}々]$/u;
const scriptOf = (ch: string | undefined) => ch === undefined ? null : KANA.test(ch) ? 'kana' : HAN.test(ch) ? 'han' : null;
/** What may join a Japanese name in a title without making it a longer name: an honorific or a particle. */
const JOINS_AFTER = { kana: /^(?:さん|ちゃん|ちゃ|くん|さま|たん|たち|せんぱい|サン|チャン|クン|と|の|が|は|も|に|へ|で|や|を|ら|から|より|って)/u, han: /^(?:様|氏|君|殿|先輩|視点)/u };
const JOINS_BEFORE = { kana: /(?:と|の|や|も)$/u, han: /(?!)/u };
const CONTINUES_AFTER = new RegExp(`^(?:${WORD}|[.\\-]+${WORD})`, 'u'), CONTINUES_BEFORE = new RegExp(`(?:${WORD}|${WORD}[.\\-]+)$`, 'u');
/** Whether the name f at index i of t stands alone. At a kana or kanji edge (Japanese and Chinese have no spaces), more
 * of the same script continues the name unless an honorific or particle joins it (胡桃のあい and 英リサーチ are other
 * names; 胡桃のあさん, 胡桃のあと, 英リサ視点 are not); another script ends it (Codex round 11 of #1516). At any other
 * edge, a word character or a "-" or "." joined to one continues it (noah_splatoon, noahа, noah-splatoon, x.noah), as in
 * the participation matcher, and so do Japanese or Chinese letters right after it unless an honorific or particle joins
 * it (noah田中 is someone else; noahさん, noah君, noahと are not; round 14). */
function standsAlone(t: string, f: string, i: number): boolean {
  const before = t.slice(0, i), after = t.slice(i + f.length), chars = [...f];
  const first = scriptOf(chars[0]), last = scriptOf(chars.at(-1));
  const prev = [...before].at(-1), next = scriptOf([...after][0]);
  const okAfter = last ? next !== last || JOINS_AFTER[last].test(after) : !CONTINUES_AFTER.test(after) && (!next || JOINS_AFTER[next].test(after));
  const okBefore = first ? scriptOf(prev) !== first || JOINS_BEFORE[first].test(before) : !CONTINUES_BEFORE.test(before);
  return okAfter && okBefore;
}
/** A title names someone when it carries one of the names (NFKC, any case) standing alone (standsAlone). */
function titleNames(title: string, names: string[]): boolean {
  const t = fold(title);
  return names.some(n => {
    const f = fold(n);
    for (let i = t.indexOf(f); i !== -1; i = t.indexOf(f, i + 1)) if (standsAlone(t, f, i)) return true;
    return false;
  });
}
function validCostreams(q: unknown): q is CostreamQuery {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return false;
  const { game, names, language } = q as Record<string, unknown>;
  const text = (v: unknown, min: number, max: number) => typeof v === 'string' && v === v.trim() && codePoints(v) >= min && codePoints(v) <= max && !/[\u0000-\u001f\u007f]/.test(v);
  return text(game, 1, 80) && Array.isArray(names) && names.length >= 1 && names.length <= 6 && names.every(n => text(n, 3, 40)) && (language === 'ja' || language === 'en');
}
/** A failure this module generated itself: its message is a fixed, safe code. */
class ProviderError extends Error {}
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
/** A required field: the value when it matches, otherwise the whole answer is malformed. */
function need(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new ProviderError('twitch_response_malformed');
  return value;
}
/** Display text, clipped to whole code points; absent or non-text is null. */
const clip = (value: unknown, max: number) => typeof value === 'string' ? [...value].slice(0, max).join('') : null;
async function readJson(res: Response, maxBytes = RESPONSE_MAX_BYTES): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw new ProviderError('twitch_response_malformed');
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => { }); throw new ProviderError('twitch_response_too_large'); }
    chunks.push(value);
  }
  const all = new Uint8Array(size); let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(all)); } catch { throw new ProviderError('twitch_response_malformed'); }
}

export function createProviderTools(options: ProviderToolOptions) {
  const fetchImpl = options.fetchImpl ?? fetch, now = options.now ?? Date.now;
  let token: { value: string; expiresAt: number } | null = null;

  async function appToken(): Promise<string> {
    if (token && token.expiresAt > now() + 60_000) return token.value;
    const body = new URLSearchParams({ client_id: options.twitch!.clientId, client_secret: options.twitch!.clientSecret, grant_type: 'client_credentials' });
    const res = await fetchImpl('https://id.twitch.tv/oauth2/token', { method: 'POST', body, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) { void res.body?.cancel().catch(() => { }); throw new ProviderError(`twitch_token_http_${res.status}`); }
    const data = await readJson(res) as { access_token?: unknown; expires_in?: unknown };
    // A bounded, header-safe token only; anything else never reaches a header.
    if (typeof data?.access_token !== 'string' || !/^[A-Za-z0-9._~+/=-]{1,512}$/.test(data.access_token)) throw new ProviderError('twitch_token_malformed');
    token = { value: data.access_token, expiresAt: now() + (Number(data.expires_in) || 3600) * 1000 };
    return token.value;
  }
  /** One Helix page and its cursor: null when there is no next page, false when there is one this code cannot follow.
   * Twitch documents the cursor only as a string: any printable one is followed (URL-encoded; Codex round 7 of #1516). */
  async function helixPage(path: string, maxBytes = RESPONSE_MAX_BYTES): Promise<{ data: Array<Record<string, unknown>>; cursor: string | null | false }> {
    const res = await fetchImpl(HELIX + path, { headers: { 'Client-Id': options.twitch!.clientId, Authorization: `Bearer ${await appToken()}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401) token = null;
    if (!res.ok) { void res.body?.cancel().catch(() => { }); throw new ProviderError(`twitch_http_${res.status}`); }
    const data = await readJson(res, maxBytes) as { data?: unknown; pagination?: { cursor?: unknown } };
    if (!data || typeof data !== 'object' || !Array.isArray(data.data) || data.data.some(x => !x || typeof x !== 'object' || Array.isArray(x))) throw new ProviderError('twitch_response_malformed');
    const cursor = data.pagination?.cursor;
    return { data: data.data as Array<Record<string, unknown>>, cursor: cursor === undefined || cursor === null || cursor === '' ? null : typeof cursor === 'string' && /^[\x21-\x7e]{1,512}$/.test(cursor) ? cursor : false };
  }
  const helix = async (path: string) => (await helixPage(path)).data;
  /** Live streams of one category whose titles name the host: up to three pages (by viewers, in the host's language),
   * at most three shown. A malformed stream is skipped, never shown. */
  async function costreams(q: CostreamQuery): Promise<Record<string, unknown>> {
    const [g] = await helix(`games?name=${encodeURIComponent(q.game)}`);
    if (!g) return { status: 'not_found' };
    const category = { id: need(g.id, NUMERIC), name: clip(g.name, 80) };
    const found: Array<Record<string, unknown>> = [];
    let scanned = 0, cursor: string | null | false = null;
    for (let page = 0; page < COSTREAM_PAGES; page++) {
      const r = await helixPage(`streams?game_id=${category.id}&type=live&language=${q.language}&first=100${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`, STREAM_PAGE_MAX_BYTES);
      scanned += r.data.length;
      for (const s of r.data) {
        if (typeof s.title !== 'string' || !titleNames(s.title, q.names)) continue;
        try { found.push({ user_id: need(s.user_id, NUMERIC), login: need(s.user_login, LOGIN), display_name: clip(s.user_name, 40), title: clip(s.title, 140), started_at: need(s.started_at, ISO) }); } catch { /* malformed: skipped */ }
      }
      cursor = r.cursor;
      if (!cursor || r.data.length === 0) break;
    }
    // A next page left unread, or one whose cursor cannot be followed, means live streams went unscanned.
    const out = { status: 'found', category, scanned, unscanned: cursor !== null, more: found.length > COSTREAMS_SHOWN, streams: found.slice(0, COSTREAMS_SHOWN) };
    // Wide titles can outgrow the acknowledgment: drop from the end, and say so.
    while (bytes(JSON.stringify(out)) > ACK_MAX_BYTES && out.streams.length > 0) { out.streams.pop(); out.more = true; }
    return out;
  }
  /** Without a reservation store the tools are known-unavailable. A reservation that fails or answers
   * malformed is a D1 write of unknown outcome: it surfaces as ReservationUnknown, never "unavailable". */
  async function reserved(kind: 'lookup' | 'alert', key: string): Promise<ProviderReservation['status'] | 'unavailable'> {
    if (!options.reserve) return 'unavailable';
    let r: ProviderReservation | null | undefined;
    try { r = await options.reserve({ kind, key }); } catch (cause) { throw new ReservationUnknown(cause); }
    if (r?.status === 'reserved' || r?.status === 'duplicate' || r?.status === 'limit') return r.status;
    throw new ReservationUnknown();
  }

  return {
    available: Object.freeze({ twitch: !!options.twitch && !!options.reserve, alerts: !!options.alertWebhookUrl && !!options.reserve }),
    async twitchLookup(input: { login?: string; video_id?: string; game?: string; names?: string[]; language?: string }): Promise<Record<string, unknown>> {
      // Co-streams take three flat fields (the contract keeps tools/list small): any one selects that mode.
      const byLogin = typeof input.login === 'string', byVideo = typeof input.video_id === 'string';
      const byCostreams = input.game !== undefined || input.names !== undefined || input.language !== undefined;
      const query = { game: input.game, names: input.names, language: input.language };
      if (Number(byLogin) + Number(byVideo) + Number(byCostreams) !== 1 || byLogin && !LOGIN.test(input.login!) || byVideo && !NUMERIC.test(input.video_id!) || byCostreams && !validCostreams(query)) return { status: 'invalid_request' };
      if (!options.twitch) return { status: 'unavailable' };
      // The D1 reservation takes only [A-Za-z0-9._-]{1,64}: a co-stream search is keyed by a digest of its query.
      const key = byLogin ? input.login!.toLowerCase() : byVideo ? input.video_id!
        : `costreams.${query.language}.${createHash('sha256').update(JSON.stringify([fold(query.game!), query.names!.map(fold)])).digest('hex').slice(0, 40)}`;
      const reservation = await reserved('lookup', key);
      if (reservation !== 'reserved') return { status: reservation === 'unavailable' ? 'unavailable' : 'limit' };
      try {
        let out: Record<string, unknown>;
        if (byCostreams) out = await costreams(query as CostreamQuery);
        else if (byVideo) {
          const [v] = await helix(`videos?id=${input.video_id}`);
          if (!v) return { status: 'not_found' };
          out = { status: 'found', video: {
            id: need(v.id, NUMERIC), user_id: need(v.user_id, NUMERIC), user_login: need(v.user_login, LOGIN), title: clip(v.title, 140),
            created_at: need(v.created_at, ISO), duration: need(v.duration, DURATION), type: need(v.type, /^(?:archive|highlight|upload)$/),
            stream_id: v.stream_id === null || v.stream_id === undefined || v.stream_id === '' ? null : need(v.stream_id, NUMERIC) } };
        } else {
          const [u] = await helix(`users?login=${input.login!.toLowerCase()}`);
          if (!u) return { status: 'not_found' };
          const userId = need(u.id, NUMERIC);
          const [s] = await helix(`streams?user_id=${userId}`);
          // The channel's current or last category: evidence of the game it plays, and only for the channel looked up.
          // It only adds to the answer, so a failed, empty or mismatched read leaves it null instead of failing the lookup.
          const [ch] = await helix(`channels?broadcaster_id=${userId}`).catch(() => []);
          const category = ch?.broadcaster_id === userId ? clip(ch.game_name, 60) : null;
          out = {
            status: 'found',
            user: { id: userId, login: need(u.login, LOGIN), display_name: clip(u.display_name, 64), created_at: need(u.created_at, ISO),
              broadcaster_type: need(u.broadcaster_type ?? '', /^(?:|affiliate|partner)$/), description: clip(u.description, 200) },
            live: s ? { broadcast_id: need(s.id, NUMERIC), title: clip(s.title, 140), game_name: clip(s.game_name, 60), started_at: need(s.started_at, ISO) } : null,
            channel: category ? { game_name: category } : null,
          };
          // Wide text can outgrow the acknowledgment: the category is given up first.
          if (bytes(JSON.stringify(out)) > ACK_MAX_BYTES) out.channel = null;
        }
        if (bytes(JSON.stringify(out)) > ACK_MAX_BYTES) return { status: 'provider_error', detail: 'twitch_response_too_large' };
        return out;
      } catch (error) {
        // Only this module's fixed codes are reported; any other failure (network,
        // runtime header validation, ...) may quote request material and is never echoed.
        return { status: 'provider_error', detail: error instanceof ProviderError ? error.message : 'twitch_unreachable' };
      }
    },

    async alert(input: { key: string; severity: 'warning' | 'error'; message: string }): Promise<{ status: string; changed: 0 | 1 }> {
      if (!options.alertWebhookUrl) return { status: 'unavailable', changed: 0 };
      const reservation = await reserved('alert', input.key);
      if (reservation === 'unavailable') return { status: 'unavailable', changed: 0 };
      if (reservation !== 'reserved') return { status: reservation, changed: 0 };
      const content = `[VspoDex reviewer · ${input.severity}] ${clip(input.message, 500)}`;
      try {
        // wait=true: Discord answers 200 with the saved message; anything else is unconfirmed.
        const url = new URL(options.alertWebhookUrl);
        url.searchParams.set('wait', 'true');
        const res = await fetchImpl(url.toString(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content, allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(10_000) });
        void res.body?.cancel().catch(() => { });
        return res.status === 200 ? { status: 'applied', changed: 1 } : { status: 'failed', changed: 0 };
      } catch {
        return { status: 'failed', changed: 0 };
      }
    },
  };
}
export type ProviderTools = ReturnType<typeof createProviderTools>;
