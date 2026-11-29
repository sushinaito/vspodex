import { describe, expect, it, vi } from 'vitest';
import { createProviderTools, type ProviderReservation } from './provider-tools';

// Reviewer provider tools: a bounded, read-only Twitch Helix lookup (the old
// Cursor reviewers had Helix access; the cloud reviewer has no Twitch
// credentials) and a deduplicated, no-ping alert to the reviewer's own channel.
// Every lookup and alert is reserved durably (in D1) before any outbound call,
// so worker restarts never reset the bounds; these tests stand in for the D1
// reservation with a shared in-memory one.
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function helix(routes: Record<string, unknown>, token: unknown = 'app-token') {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    // Native fetch validates header values; emulate it so malformed tokens throw as they would.
    if (init?.headers) new Headers(init.headers as ConstructorParameters<typeof Headers>[0]);
    if (url.startsWith('https://id.twitch.tv/oauth2/token')) return json({ access_token: token, expires_in: 3600 });
    const path = url.replace('https://api.twitch.tv/helix/', '');
    for (const [prefix, body] of Object.entries(routes)) if (path.startsWith(prefix)) return typeof body === 'string' ? new Response(body, { headers: { 'content-type': 'application/json' } }) : json(body);
    return json({ data: [] });
  });
}
/** The D1 reservation's semantics, shared across tool instances like the database is across restarts. */
function memoryReservation(limits = { lookupsPerHour: 30, alertsPerDay: 12 }) {
  const rows: Array<{ kind: string; key: string; at: number }> = [];
  let now = 0;
  const reserve = vi.fn(async ({ kind, key }: { kind: 'lookup' | 'alert'; key: string }): Promise<ProviderReservation> => {
    if (kind === 'alert' && rows.some(r => r.kind === 'alert' && r.key === key && r.at > now - 6 * 3_600_000)) return { status: 'duplicate' };
    const day = new Date(now).toISOString().slice(0, 10);
    const used = rows.filter(r => r.kind === kind && (kind === 'lookup' ? r.at > now - 3_600_000 : new Date(r.at).toISOString().slice(0, 10) === day)).length;
    if (used >= (kind === 'lookup' ? limits.lookupsPerHour : limits.alertsPerDay)) return { status: 'limit' };
    rows.push({ kind, key, at: now });
    return { status: 'reserved' };
  });
  return { reserve, advance: (ms: number) => { now += ms; }, rows };
}
const user = { id: '555', login: 'guest', display_name: 'Guest', created_at: '2020-01-01T00:00:00Z', broadcaster_type: 'affiliate', description: 'x'.repeat(500) };
const twitch = { clientId: 'id', clientSecret: 'secret' };

describe('reviewer provider tools', () => {
  it('looks up a Twitch login with its live broadcast, reusing one app token', async () => {
    const fetchImpl = helix({ 'users?login=guest': { data: [user] }, 'streams?user_id=555': { data: [{ id: '888', title: 'Live now', game_name: 'VALORANT', started_at: '2026-10-10T01:00:00Z' }] } });
    const tools = createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl, now: () => 0 });
    const out = await tools.twitchLookup({ login: 'Guest' });
    expect(out).toMatchObject({ status: 'found', user: { id: '555', login: 'guest', display_name: 'Guest', broadcaster_type: 'affiliate' }, live: { broadcast_id: '888', title: 'Live now', game_name: 'VALORANT' } });
    expect(String((out as any).user.description).length).toBeLessThanOrEqual(200);
    // No channel information answered: the last category is unknown, never invented.
    expect((out as any).channel).toBeNull();
    await tools.twitchLookup({ login: 'guest' });
    expect(fetchImpl.mock.calls.filter(c => String(c[0]).includes('oauth2/token'))).toHaveLength(1);
    const helixCall = fetchImpl.mock.calls.find(c => String(c[0]).includes('/helix/users'))!;
    expect((helixCall[1] as RequestInit).headers).toMatchObject({ 'Client-Id': 'id', Authorization: 'Bearer app-token' });
  });

  it('looks up a VOD by id and reports unknown accounts or videos as not_found', async () => {
    const fetchImpl = helix({ 'videos?id=999': { data: [{ id: '999', user_id: '555', user_login: 'guest', title: 'VOD', created_at: '2026-10-09T00:00:00Z', duration: '3h2m1s', type: 'archive', stream_id: '888' }] } });
    const tools = createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl, now: () => 0 });
    expect(await tools.twitchLookup({ video_id: '999' })).toMatchObject({ status: 'found', video: { id: '999', user_login: 'guest', type: 'archive', stream_id: '888' } });
    expect(await tools.twitchLookup({ login: 'nobody' })).toEqual({ status: 'not_found' });
    expect(await tools.twitchLookup({ video_id: '1' })).toEqual({ status: 'not_found' });
  });

  // GPT-6 Pro round 1 (#1472): a malformed or oversized upstream answer must come
  // back as a small provider_error, never as fields the dispatcher refuses.
  // Codex round 3 of #1505: the identity check needs direct evidence of the game an account plays.
  it("adds the channel's current or last category, and degrades to none when that read fails", async () => {
    const fetchImpl = helix({ 'users?login=guest': { data: [user] }, 'channels?broadcaster_id=555': { data: [{ broadcaster_id: '555', game_name: 'Apex Legends', title: 'ranked' }] } });
    const out = await createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl, now: () => 0 }).twitchLookup({ login: 'guest' });
    expect(out).toMatchObject({ status: 'found', live: null, channel: { game_name: 'Apex Legends' } });
    expect(fetchImpl.mock.calls.map(c => String(c[0])).filter(u => u.includes('/helix/'))).toEqual([
      'https://api.twitch.tv/helix/users?login=guest', 'https://api.twitch.tv/helix/streams?user_id=555', 'https://api.twitch.tv/helix/channels?broadcaster_id=555']);
    const reserve = memoryReservation().reserve;
    // Codex round 5 of #1505: a category is evidence only for the channel that was looked up.
    for (const channels of ['not json', { data: [{ broadcaster_id: '555', game_name: '' }] }, { data: [] }, { data: [{ broadcaster_id: '556', game_name: 'Apex Legends' }] }, { data: [{ game_name: 'Apex Legends' }] }]) {
      const degraded = await createProviderTools({ twitch, reserve, fetchImpl: helix({ 'users?login=guest': { data: [user] }, 'channels?broadcaster_id=555': channels }), now: () => 0 }).twitchLookup({ login: 'guest' });
      expect(degraded).toMatchObject({ status: 'found', user: { id: '555' }, channel: null });
    }
  });
  it('validates every Helix field and bounds the whole acknowledgment', async () => {
    const reserve = memoryReservation().reserve;
    const cases: Record<string, unknown>[] = [
      { 'videos?id=999': { data: [{}] } },
      { 'videos?id=999': { data: [{ id: 999, user_id: '555', user_login: 'guest', title: 'VOD', created_at: '2026-10-09T00:00:00Z', duration: '3h', type: 'archive' }] } },
      { 'videos?id=999': { data: [{ id: '999', user_id: '555', user_login: 'bad login!', title: 'VOD', created_at: '2026-10-09T00:00:00Z', duration: '3h', type: 'archive' }] } },
      { 'videos?id=999': '{"data":[' + '{"id":"1"},'.repeat(20000) + '{"id":"2"}]}' },
      { 'videos?id=999': 'not json' },
    ];
    for (const routes of cases) {
      const tools = createProviderTools({ twitch, reserve, fetchImpl: helix(routes), now: () => 0 });
      const out = await tools.twitchLookup({ video_id: '999' });
      expect(out.status).toBe('provider_error');
      expect(JSON.stringify(out).length).toBeLessThanOrEqual(2048);
    }
    const long = createProviderTools({ twitch, reserve, fetchImpl: helix({ 'users?login=guest': { data: [{ ...user, display_name: 'G'.repeat(5000), description: 'd'.repeat(5000) }] }, 'streams?user_id=555': { data: [{ id: '888', title: 't'.repeat(5000), game_name: 'g'.repeat(5000), started_at: '2026-10-10T01:00:00Z' }] } }), now: () => 0 });
    const out = await long.twitchLookup({ login: 'guest' });
    expect(out.status).toBe('found');
    expect(new TextEncoder().encode(JSON.stringify(out)).byteLength).toBeLessThanOrEqual(2048);
    expect(Object.values((out as any).user).every(v => v !== undefined)).toBe(true);
    // Wide text everywhere: the answer fits without the category and not with it, so the category is given up
    // (Codex round 4 of #1505: the earlier fixture fit either way and never reached that branch).
    const wide = 'あ'.repeat(5000);
    const wideLookup = (category: string) => createProviderTools({ twitch, reserve, fetchImpl: helix({ 'users?login=guest': { data: [{ ...user, display_name: wide, description: wide }] },
      'streams?user_id=555': { data: [{ id: '888', title: wide, game_name: wide, started_at: '2026-10-10T01:00:00Z' }] }, 'channels?broadcaster_id=555': { data: [{ broadcaster_id: '555', game_name: category }] } }), now: () => 0 }).twitchLookup({ login: 'guest' });
    const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;
    const dropped = await wideLookup('😀'.repeat(5000));
    expect(dropped).toMatchObject({ status: 'found', user: { id: '555' }, channel: null });
    expect(size(dropped)).toBeLessThanOrEqual(1900);
    expect(size({ ...dropped, channel: { game_name: '😀'.repeat(60) } })).toBeGreaterThan(1900);
    expect(await wideLookup('Apex Legends')).toMatchObject({ status: 'found', channel: { game_name: 'Apex Legends' } });
  });

  // Oct 14: Noa's "８人でプラベ" named nobody; 赤見かるび's live Twitch title in the same category named the whole lobby.
  describe('co-streams: live streams in a category whose titles name the host', () => {
    const SPLA = { id: '1158884259', name: 'Splatoon 3' };
    const live = (login: string, title: string, extra: Record<string, unknown> = {}) => ({ id: '9' + login.length, user_id: String(100 + login.length), user_login: login, user_name: login.toUpperCase(), game_id: SPLA.id, game_name: 'Splatoon 3', type: 'live', title, viewer_count: 10, started_at: '2026-10-14T11:03:32Z', language: 'ja', tags: ['日本語'], ...extra });
    const lookup = (routes: Record<string, unknown>, reserve = memoryReservation().reserve) => createProviderTools({ twitch, reserve, fetchImpl: helix(routes), now: () => 0 })
      .twitchLookup({ game: 'Splatoon 3', names: ['胡桃のあ', 'noah'], language: 'ja' });
    it('lists the live streams of the category whose titles carry a name, ASCII names as whole words', async () => {
      const reserve = memoryReservation();
      const fetchImpl = helix({ 'games?name=Splatoon%203': { data: [SPLA] }, 'streams?game_id=1158884259': { data: [
        live('akamikarubi', '今日はスプラトゥーンカスタム！！🦑なるせ らっだぁ GON P-P ぐちつぼ 胡桃のあ うるか'),
        live('someone', 'このあと雑談'), live('noahsark', 'noahs ark run'), live('en_guest', 'Customs with Noah tonight'), live('other', 'ランダムマッチ')] } });
      const out = await createProviderTools({ twitch, reserve: reserve.reserve, fetchImpl, now: () => 0 }).twitchLookup({ game: 'Splatoon 3', names: ['胡桃のあ', 'noah'], language: 'ja' });
      expect(out).toEqual({ status: 'found', category: SPLA, scanned: 5, unscanned: false, more: false, streams: [
        { user_id: '111', login: 'akamikarubi', display_name: 'AKAMIKARUBI', title: '今日はスプラトゥーンカスタム！！🦑なるせ らっだぁ GON P-P ぐちつぼ 胡桃のあ うるか', started_at: '2026-10-14T11:03:32Z' },
        { user_id: '108', login: 'en_guest', display_name: 'EN_GUEST', title: 'Customs with Noah tonight', started_at: '2026-10-14T11:03:32Z' }] });
      expect(fetchImpl.mock.calls.map(c => String(c[0])).filter(u => u.includes('/helix/'))).toEqual([
        'https://api.twitch.tv/helix/games?name=Splatoon%203', 'https://api.twitch.tv/helix/streams?game_id=1158884259&type=live&language=ja&first=100']);
      // One lookup reservation, under a key the D1 reservation accepts (it refuses anything but [A-Za-z0-9._-]{1,64},
      // and a refused reservation is an unknown outcome that latches reviewer writes).
      expect(reserve.rows).toHaveLength(1);
      expect(reserve.rows[0]).toMatchObject({ kind: 'lookup', key: expect.stringMatching(/^costreams\.ja\.[0-9a-f]{40}$/) });
      expect(reserve.rows[0]!.key).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
    });
    // Codex round 5 of #1516: a title is matched in full, so the check must see it in full too: "vs" or "watching"
    // after a cut would hide that the host is an opponent or a topic. Twitch titles are at most 140 characters.
    // Codex round 7 of #1516: Twitch documents the cursor only as a string. Any printable cursor is followed, URL-encoded.
    it('follows any printable cursor, URL-encoded', async () => {
      const fetchImpl = helix({ 'games?name=': { data: [SPLA] }, 'streams?game_id=1158884259&type=live&language=ja&first=100&after=': { data: [], pagination: {} },
        'streams?game_id=': { data: [live('akamikarubi', '胡桃のあ プラベ')], pagination: { cursor: 'eyJ+a/b==' } } });
      const out: any = await createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl, now: () => 0 }).twitchLookup({ game: 'Splatoon 3', names: ['胡桃のあ'], language: 'ja' });
      expect(fetchImpl.mock.calls.map(c => String(c[0])).filter(u => u.includes('after='))).toEqual(['https://api.twitch.tv/helix/streams?game_id=1158884259&type=live&language=ja&first=100&after=eyJ%2Ba%2Fb%3D%3D']);
      expect(out.unscanned).toBe(false);
    });
    it('returns the whole title, up to Twitch\'s 140 characters', async () => {
      const title = 'カスタム大会 '.repeat(16).slice(0, 120) + ' vs 胡桃のあ';
      const out: any = await lookup({ 'games?name=Splatoon%203': { data: [SPLA] }, 'streams?game_id=1158884259': { data: [live('rival', title)] } });
      expect([...title].length).toBeGreaterThan(100);
      expect(out.streams[0].title).toBe(title);
    });
    it('reads at most three pages, says when live streams were left unscanned, and an unknown category is not_found', async () => {
      const page = (n: number, cursor: string | null) => ({ data: Array.from({ length: 2 }, (_, i) => live(`p${n}_${i}`, i ? 'x' : '胡桃のあ と')), pagination: cursor ? { cursor } : {} });
      const fetchImpl = helix({ 'games?name=': { data: [SPLA] },
        'streams?game_id=1158884259&type=live&language=ja&first=100&after=c2': page(3, 'c3'),
        'streams?game_id=1158884259&type=live&language=ja&first=100&after=c1': page(2, 'c2'),
        'streams?game_id=1158884259': page(1, 'c1') });
      const out = await createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl, now: () => 0 }).twitchLookup({ game: 'Splatoon 3', names: ['胡桃のあ'], language: 'ja' }) as any;
      expect(fetchImpl.mock.calls.filter(c => String(c[0]).includes('/helix/streams'))).toHaveLength(3);
      expect(out).toMatchObject({ status: 'found', scanned: 6, unscanned: true, more: false });
      expect(out.streams.map((s: any) => s.login)).toEqual(['p1_0', 'p2_0', 'p3_0']);
      expect(await lookup({ 'games?name=': { data: [] } })).toEqual({ status: 'not_found' });
    });
    // Codex round 1 of #1516: a cursor that cannot be followed ended the scan as if it were complete.
    it('a cursor it cannot follow ends the scan as partial (unscanned), never as complete', async () => {
      const fetchImpl = helix({ 'games?name=': { data: [SPLA] }, 'streams?game_id=': { data: [live('akamikarubi', '胡桃のあ プラベ')], pagination: { cursor: 'not a cursor!' } } });
      const out = await createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl, now: () => 0 }).twitchLookup({ game: 'Splatoon 3', names: ['胡桃のあ'], language: 'ja' }) as any;
      expect(out).toMatchObject({ status: 'found', scanned: 1, unscanned: true });
      expect(fetchImpl.mock.calls.filter(c => String(c[0]).includes('/helix/streams'))).toHaveLength(1);
      const empty = await lookup({ 'games?name=': { data: [SPLA] }, 'streams?game_id=': { data: [], pagination: { cursor: '' } } }) as any;
      expect(empty).toMatchObject({ status: 'found', scanned: 0, unscanned: false });
    });
    // Codex round 1 of #1516: "_" continues a name, as in the participation matcher (noah_splatoon is someone else).
    it('an ASCII name joined to letters, digits or "_" is another name', async () => {
      const out = await lookup({ 'games?name=': { data: [SPLA] }, 'streams?game_id=': { data: [
        live('a1', 'noah_splatoon customs'), live('a2', 'with host_noah'), live('a3', 'noah2 lobby'), live('a4', 'customs w/ Noah!')] } }) as any;
      expect(out.streams.map((s: any) => s.login)).toEqual(['a4']);
    });
    // Codex round 2 of #1516: letters of other space-separated scripts, and "-" or "." joined to a letter or digit,
    // continue a name too; Japanese text right after the name (an honorific, a particle) does not.
    it('a name continued by another alphabet or joined punctuation is another name; Japanese right after it is not', async () => {
      const titles = (t: string[]) => ({ 'games?name=': { data: [SPLA] }, 'streams?game_id=': { data: t.map((title, i) => live(`b${i}`, title)) } });
      const rejected = await lookup(titles(['noahа customs', 'noah-splatoon customs', 'with x.noah', 'noah.tv lobby', 'ноah lobby', 'noahé lobby'])) as any;
      expect(rejected.streams).toEqual([]);
      // Codex round 3: any other script's letters continue a name too (Hebrew, Thai, Hangul, Arabic, Devanagari).
      const other = await lookup(titles(['noahא customs', 'noahก lobby', 'noah한 lobby', 'xنnoah', 'noahक'])) as any;
      expect(other.streams).toEqual([]);
      const accepted = await lookup(titles(['Noahさんとプラベ', 'w/ Noahと', 'customs with noah.', '(noah) lobby'])) as any;
      expect(accepted.streams.map((s: any) => s.login)).toEqual(['b0', 'b1', 'b2']); // three shown, more: true
      expect(accepted.more).toBe(true);
      const kanji = await lookup(titles(['noah君とカスタム', 'ノアnoahとカスタム', 'noahさん', 'noah視点'])) as any;
      expect(kanji.streams.map((s: any) => s.login)).toEqual(['b0', 'b1', 'b2']);
      expect(kanji.more).toBe(true);
      // Codex round 14: Japanese or Chinese letters right after an ASCII name continue it (noah田中 is someone else)
      // unless an honorific or particle joins it, as for a Japanese name.
      const longer = await lookup(titles(['noah田中 customs', 'noahカスタム', 'noahりん lobby'])) as any;
      expect(longer.streams).toEqual([]);
    });
    // Codex round 11 of #1516: Japanese and Chinese names have no spaces around them, so a title naming a longer name
    // (胡桃のあい) is someone else. Right after a kana name, more kana must be an honorific or a particle; right after a
    // kanji name, more kanji must be an honorific (様, 先輩) or 視点; before a name, more of its first script must be a
    // particle (と, の). A different script (kanji after kana, kana after kanji, Latin, punctuation) ends a name.
    it('a Japanese name continued by more of its own script is another name, unless an honorific or particle joins it', async () => {
      const names = async (title: string, name = '胡桃のあ') => ((await createProviderTools({ twitch, reserve: memoryReservation().reserve, now: () => 0,
        fetchImpl: helix({ 'games?name=': { data: [SPLA] }, 'streams?game_id=': { data: [live('c0', title)] } }) })
        .twitchLookup({ game: 'Splatoon 3', names: [name], language: 'ja' })) as any).streams.length === 1;
      for (const title of ['胡桃のあいとプラベ', '胡桃のあーるカスタム', 'プラベ w/ 胡桃のあんず']) expect(await names(title)).toBe(false);
      for (const title of ['胡桃のあさんとプラベ', '胡桃のあちゃん', 'w/胡桃のあと', '胡桃のあの部屋', '胡桃のあ視点', '【胡桃のあ】', '胡桃のあたち', 'プラベ 胡桃のあ', '胡桃のあvsらっだぁ'])
        expect(await names(title)).toBe(true);
      expect(await names('英リサーチ配信', '英リサ')).toBe(false);
      expect(await names('英リサとミミ', '英リサ')).toBe(true);
      expect(await names('日英リサ', '英リサ')).toBe(false); // kanji before a kanji-first name
      expect(await names('ぶいすぽ英リサ', '英リサ')).toBe(true); // kana before a kanji-first name
      expect(await names('あぐちつぼカスタム', 'ぐちつぼ')).toBe(false);
      expect(await names('らっだぁとぐちつぼ', 'ぐちつぼ')).toBe(true); // a particle before
      expect(await names('一ノ瀬家', '一ノ瀬')).toBe(false);
      expect(await names('一ノ瀬様', '一ノ瀬')).toBe(true);
      expect(await names('一ノ瀬視点', '一ノ瀬')).toBe(true);
      expect(await names('一ノ瀬さん', '一ノ瀬')).toBe(true);
    });
    it('shows at most three streams inside the acknowledgment, skips malformed ones, and refuses bad requests', async () => {
      const wide = '胡桃のあ ' + 'あ'.repeat(400);
      const many = await lookup({ 'games?name=': { data: [SPLA] }, 'streams?game_id=': { data: [
        live('bad login!', '胡桃のあ'), ...Array.from({ length: 5 }, (_, i) => live(`w${i}`, wide, { user_name: 'ゆ'.repeat(200) }))] } }) as any;
      expect(many.status).toBe('found');
      expect(many.streams.length).toBeGreaterThan(0);
      expect(many.streams.length).toBeLessThanOrEqual(3);
      expect(many.streams.map((s: any) => s.login)).not.toContain('bad login!');
      expect(many.more).toBe(true);
      expect(new TextEncoder().encode(JSON.stringify(many)).byteLength).toBeLessThanOrEqual(1900);
      const tools = createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl: helix({}), now: () => 0 });
      for (const costreams of [{ game: '', names: ['胡桃のあ'], language: 'ja' }, { game: 'Splatoon 3', names: [], language: 'ja' }, { game: 'Splatoon 3', names: ['のあ'], language: 'ja' },
        { game: 'Splatoon 3', names: Array(7).fill('胡桃のあ'), language: 'ja' }, { game: 'Splatoon 3', names: ['胡桃のあ'], language: 'fr' }, { game: 'x'.repeat(81), names: ['胡桃のあ'], language: 'ja' }])
        expect(await tools.twitchLookup(costreams as any)).toEqual({ status: 'invalid_request' });
      expect(await tools.twitchLookup({ login: 'guest', game: 'Splatoon 3', names: ['胡桃のあ'], language: 'ja' })).toEqual({ status: 'invalid_request' });
      // Any one co-stream field selects that mode, and then all three must be valid.
      for (const partial of [{ game: 'Splatoon 3' }, { names: ['胡桃のあ'] }, { language: 'ja' }, { game: 'Splatoon 3', names: ['胡桃のあ'] }]) expect(await tools.twitchLookup(partial as any)).toEqual({ status: 'invalid_request' });
    });
  });

  // GPT-6 Pro round 3 (#1472): provider errors never carry exception text, so
  // token material can never cross into the reviewer-visible result.
  it('a malformed OAuth token or any unexpected failure yields a fixed provider_error without secrets', async () => {
    for (const token of ['syntheticoauthsecret1234567890\r\nextra', 'syntheticoauthsecret 1234567890', '', 'x'.repeat(600), 12345]) {
      const tools = createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl: helix({ 'users?login=guest': { data: [user] } }, token), now: () => 0 });
      const out = await tools.twitchLookup({ login: 'guest' });
      expect(out.status).toBe('provider_error');
      expect(JSON.stringify(out)).not.toMatch(/syntheticoauthsecret|xxxxxxxxxx/);
    }
    const throwing = vi.fn(async () => { throw new Error('connect failed for Bearer syntheticoauthsecret1234567890'); });
    const out = await createProviderTools({ twitch, reserve: memoryReservation().reserve, fetchImpl: throwing, now: () => 0 }).twitchLookup({ video_id: '999' });
    expect(out).toEqual({ status: 'provider_error', detail: 'twitch_unreachable' });
  });

  it('refuses malformed requests, works only with credentials and a reservation, and honours the durable bound', async () => {
    const fetchImpl = helix({ 'users?login=': { data: [user] } });
    const none = createProviderTools({ twitch: null, reserve: memoryReservation().reserve, fetchImpl, now: () => 0 });
    expect(await none.twitchLookup({ login: 'guest' })).toEqual({ status: 'unavailable' });
    expect(await createProviderTools({ twitch, reserve: null, fetchImpl, now: () => 0 }).twitchLookup({ login: 'guest' })).toEqual({ status: 'unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
    const shared = memoryReservation({ lookupsPerHour: 3, alertsPerDay: 12 });
    const tools = createProviderTools({ twitch, reserve: shared.reserve, fetchImpl, now: () => 0 });
    expect(await tools.twitchLookup({})).toEqual({ status: 'invalid_request' });
    expect(await tools.twitchLookup({ login: 'guest', video_id: '1' })).toEqual({ status: 'invalid_request' });
    expect(await tools.twitchLookup({ login: 'not a login!' })).toEqual({ status: 'invalid_request' });
    for (let i = 0; i < 3; i++) expect((await tools.twitchLookup({ login: 'guest' })).status).toBe('found');
    // A restarted worker shares the durable reservation: the bound holds.
    const restarted = createProviderTools({ twitch, reserve: shared.reserve, fetchImpl, now: () => 0 });
    expect(await restarted.twitchLookup({ login: 'guest' })).toEqual({ status: 'limit' });
    shared.advance(3_600_001);
    expect((await restarted.twitchLookup({ login: 'guest' })).status).toBe('found');
    // A failing reservation may still commit: it is an unknown outcome, never "unavailable" (review of #1485, round 2).
    const failing = createProviderTools({ twitch, reserve: async () => { throw new Error('D1 down'); }, fetchImpl, now: () => 0 });
    await expect(failing.twitchLookup({ login: 'guest' })).rejects.toThrow('reservation_unknown');
  });

  it('alerts post once per key, never ping, wait for Discord to confirm, and keep their bounds across restarts', async () => {
    const posts: Array<{ url: string; body: any }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => { posts.push({ url: String(input), body: JSON.parse(String(init?.body)) }); return json({ id: '1' }); });
    const shared = memoryReservation({ lookupsPerHour: 30, alertsPerDay: 2 });
    expect(await createProviderTools({ twitch: null, reserve: shared.reserve, fetchImpl, now: () => 0 }).alert({ key: 'k', severity: 'error', message: 'm' })).toEqual({ status: 'unavailable', changed: 0 });
    const webhook = 'https://discord.com/api/webhooks/1/token?thread_id=42';
    const tools = createProviderTools({ twitch: null, reserve: shared.reserve, alertWebhookUrl: webhook, fetchImpl, now: () => 0 });
    expect(await tools.alert({ key: 'writer-unknown', severity: 'error', message: '@everyone writer stuck' })).toEqual({ status: 'applied', changed: 1 });
    const sent = new URL(posts[0]!.url);
    expect(sent.searchParams.get('wait')).toBe('true');
    expect(sent.searchParams.get('thread_id')).toBe('42');
    expect(posts[0]!.body).toMatchObject({ allowed_mentions: { parse: [] } });
    expect(posts[0]!.body.content).toContain('[VspoDex reviewer · error]');
    const restarted = createProviderTools({ twitch: null, reserve: shared.reserve, alertWebhookUrl: webhook, fetchImpl, now: () => 0 });
    expect(await restarted.alert({ key: 'writer-unknown', severity: 'error', message: 'again' })).toEqual({ status: 'duplicate', changed: 0 });
    expect(await restarted.alert({ key: 'cap', severity: 'warning', message: 'second' })).toEqual({ status: 'applied', changed: 1 });
    expect(await restarted.alert({ key: 'third', severity: 'warning', message: 'third' })).toEqual({ status: 'limit', changed: 0 });
    expect(posts).toHaveLength(2);
  });

  it('a webhook answer that does not confirm the message, or a failed post, is reported, keeps its reservation and is not retried', async () => {
    for (const response of [() => new Response(null, { status: 204 }), () => new Response('down', { status: 500 }), () => { throw new Error('network'); }]) {
      const shared = memoryReservation();
      const fetchImpl = vi.fn(async () => response());
      const tools = createProviderTools({ twitch: null, reserve: shared.reserve, alertWebhookUrl: 'https://discord.com/api/webhooks/1/token', fetchImpl, now: () => 0 });
      expect(await tools.alert({ key: 'k', severity: 'warning', message: 'm' })).toEqual({ status: 'failed', changed: 0 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await tools.alert({ key: 'k', severity: 'warning', message: 'm' })).toEqual({ status: 'duplicate', changed: 0 });
    }
  });
});

describe('unknown reservation outcomes (review of #1485, round 2)', () => {
  // A reservation is a D1 write. When its outcome is unknown it may still commit
  // (until its deadline fence), so it must reach the corrections dispatcher as an
  // unknown outcome, which latches writes, never as a known "unavailable".
  const twitch = { clientId: 'c', clientSecret: 's' };
  it('an unknown or malformed reservation rejects with reservation_unknown and nothing is sent', async () => {
    const remote = Error('D1 remote operation failed; outcome may have committed; do not automatically retry');
    for (const reserve of [vi.fn(async () => { throw remote; }), vi.fn(async () => ({ status: 'weird' } as never)), vi.fn(async () => null as never)]) {
      const fetchImpl = helix({});
      const tools = createProviderTools({ twitch, alertWebhookUrl: 'https://discord.example/api/webhooks/1/x', reserve, fetchImpl, now: () => 0 });
      await expect(tools.twitchLookup({ login: 'guest' })).rejects.toThrow('reservation_unknown');
      await expect(tools.alert({ key: 'k', severity: 'warning', message: 'm' })).rejects.toThrow('reservation_unknown');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    // With no reservation store configured at all, the tools are a known "unavailable".
    const none = createProviderTools({ twitch, reserve: undefined as never, fetchImpl: helix({}), now: () => 0 });
    expect(await none.twitchLookup({ login: 'guest' })).toEqual({ status: 'unavailable' });
  });
});
