// A finite, opt-in staging comparison. Production never enters this path.
const STAGING_HOST = 'staging.vspodex.app';
const MAX_AGE_MS = 15 * 60 * 1000;
const DEADLINE_MS = 250;
const MAX_BYTES = 262144;
const READ = `SELECT s.row_count AS expected_rows,c.ordinal,c.id,c.slug,c.display_name,
  c.avatar_url,c.primary_platform,c.country,c.accent_color,c.generation,c.legacy_team,c.aliases_json
  FROM pilot_roster_control p
  JOIN pilot_roster_snapshot s ON s.id=p.active_snapshot
  JOIN pilot_roster_channel c ON c.snapshot_id=s.id
  WHERE p.singleton=1 AND s.id=?1 AND s.source_project='projectrefplaceholdr'
  ORDER BY c.ordinal LIMIT 201`;

function validReceipt(result) {
  const meta = result?.meta;
  return result?.success === true && Array.isArray(result.results) && meta
    && ['rows_read', 'rows_written', 'size_after'].every(k => Number.isSafeInteger(meta[k]) && meta[k] >= 0)
    && meta.rows_read <= 2000 && meta.rows_written === 0 && meta.size_after <= 5 * 1024 * 1024;
}

async function readSnapshot(db, snapshot) {
  const result = await db.prepare(READ).bind(snapshot).all();
  if (!validReceipt(result)) throw new Error('receipt');
  const rows = result.results;
  if (rows.length < 1 || rows.length > 200) throw new Error('count');
  const channels = rows.map((r, ordinal) => {
    if (r.ordinal !== ordinal || r.expected_rows !== rows.length) throw new Error('order/count');
    return { id: r.id, slug: r.slug, displayName: r.display_name, avatarUrl: r.avatar_url,
      primaryPlatform: r.primary_platform, country: r.country, accentColor: r.accent_color,
      generation: r.generation, legacyTeam: r.legacy_team,
      aliases: r.aliases_json === null ? null : JSON.parse(r.aliases_json) };
  });
  // The trusted operator pinned this hash only after the strict source helper
  // and provider-accounting gates passed. Never accept a partial/corrupt DTO.
  const canonical = new TextEncoder().encode(JSON.stringify(channels));
  if (canonical.byteLength > MAX_BYTES) throw new Error('bytes');
  const digest = await crypto.subtle.digest('SHA-256', canonical);
  const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  if (actual !== snapshot) throw new Error('hash');
  return { channels, meta: result.meta };
}

export async function channelIndexTrial(request, env, ctx, next) {
  if (env.D1_ROSTER_TRIAL_ENABLED !== '1'
      || env.NEXT_REGIONAL_CACHE_NAMESPACE !== 'vspodex-staging') return null;
  const url = new URL(request.url);
  if (url.protocol !== 'https:' || url.hostname !== STAGING_HOST || request.method !== 'GET'
      || url.pathname !== '/api/channels/index' || url.search) return null;
  const fallback = async reason => {
    const response = await next();
    const headers = new Headers(response.headers);
    // Give both sides of this finite comparison identical cache conditions.
    headers.set('Cache-Control', 'no-store');
    headers.set('X-D1-Roster-Source', 'supabase');
    headers.set('X-D1-Roster-Reason', reason);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
  if (request.headers.get('x-d1-roster-trial') === 'supabase') return fallback('baseline');
  const verifiedAt = env.D1_ROSTER_TRIAL_VERIFIED_AT;
  const age = Date.now() - Date.parse(verifiedAt);
  if (typeof verifiedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(verifiedAt)
      || !Number.isFinite(age) || age < 0 || age >= MAX_AGE_MS
      || new Date(verifiedAt).toISOString() !== verifiedAt) return fallback('expired');
  const snapshot = env.D1_ROSTER_TRIAL_SNAPSHOT;
  if (!env.D1_ROSTER_DB || typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot))
    return fallback('configuration');
  let timer;
  const started = performance.now();
  try {
    const query = readSnapshot(env.D1_ROSTER_DB, snapshot);
    // A response deadline cannot cancel D1 work. Retain the operator's full
    // read reservation on timeout; do not issue a retry. Observe rejection
    // and let an already dispatched request finish within the Worker event.
    ctx.waitUntil(query.catch(() => {}));
    const result = await Promise.race([query, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), DEADLINE_MS);
    })]);
    // Freshness may expire while a query is in flight; check before returning.
    const endAge = Date.now() - Date.parse(verifiedAt);
    if (endAge < 0 || endAge >= MAX_AGE_MS) return fallback('expired');
    return Response.json({ channels: result.channels }, { headers: {
      'Cache-Control': 'no-store',
      'X-D1-Roster-Source': 'd1', 'X-D1-Roster-Snapshot': snapshot,
      'X-D1-Roster-Rows-Read': String(result.meta.rows_read),
      'X-D1-Roster-Rows-Written': String(result.meta.rows_written),
      'X-D1-Roster-Storage-Bytes': String(result.meta.size_after),
      'Server-Timing': `d1-roster;dur=${(performance.now() - started).toFixed(2)}`,
    } });
  } catch {
    return fallback('unavailable-or-invalid');
  } finally { clearTimeout(timer); }
}
