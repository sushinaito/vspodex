import postgres from 'postgres';
import { schemas, type Input, type ToolName } from './contracts';
import { createCorrectionAdmission } from './budget';
import { publishTwitchLive, readTwitchSnapshot } from './twitch-live';
import { createProductionDiscovery } from './discovery-store';

import { ReviewDeferred } from './errors';
export { ReviewDeferred } from './errors';

const result = (status: string, changed = 0) => ({status, changed});

export function createReviewStore(url: string) {
  const parsed = new URL(url);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
    || !decodeURIComponent(parsed.username).match(/^grok_bot_corrections(?:\.projectrefplaceholdr)?$/)) {
    throw new Error('Correction connection must use grok_bot_corrections');
  }
  const sql = postgres(url, { max:1, prepare:false, idle_timeout:0, connect_timeout:3,
    connection:{application_name:'grok-bot-corrections', statement_timeout:3000,
      lock_timeout:500, idle_in_transaction_session_timeout:5000} });
  const admit = createCorrectionAdmission(sql);
  const discover = createProductionDiscovery(sql);
  return {close:() => sql.end({timeout:1}), call: async (name: ToolName, input: unknown) => {
    const args = schemas[name].parse(input);
    const admission = await admit(name,args);
    const value = name==='review_find_collaborators'
      ? await discover(args as Input<'review_find_collaborators'>) : await runReview(sql,name,args);
    return name === 'review_capabilities' ? {...value,budget_policy:admission.policy} : value;
  }};
}

/** No SQL, identifiers, credentials or arbitrary JSON write payloads from MCP. */
export async function runReview(sql: postgres.Sql, name: ToolName, input: unknown) {
  const args = schemas[name].parse(input);
  return sql.begin(async tx => {
    await tx`SET LOCAL statement_timeout = '3s'`;
    await tx`SET LOCAL lock_timeout = '500ms'`;
    const [cap] = await tx`SELECT current_user AS role,
      current_setting('transaction_read_only') AS read_only,
      has_column_privilege(current_user,'public.stream_collaborator','matched_channel_id','UPDATE') AS chips,
      has_column_privilege(current_user,'public.stream_classification','raw_json','UPDATE') AS classification,
      (has_table_privilege(current_user,'public.stream_event_stream','INSERT')
        AND has_table_privilege(current_user,'public.stream_event_stream','UPDATE')
        AND has_table_privilege(current_user,'public.stream_event_stream','DELETE')) AS events,
      coalesce(has_function_privilege(current_user,to_regprocedure('public.review_create_stream_event(jsonb,jsonb)'),'EXECUTE'),false) AS create_event,
      (SELECT bool_and(has_column_privilege(current_user,'public.external_stream',col,'SELECT'))
        FROM unnest(ARRAY['id','external_streamer_id','platform','platform_video_id','status','actual_start_at',
          'actual_end_at','expires_at','last_polled_at','updated_at']) col)
      AND (SELECT bool_and(has_column_privilege(current_user,'public.external_stream',col,'INSERT'))
        FROM unnest(ARRAY['external_streamer_id','platform','platform_video_id','title','thumbnail_url','status',
          'actual_start_at','actual_end_at','detected_via_stream_id','expires_at','last_polled_at']) col)
      AND (SELECT bool_and(has_column_privilege(current_user,'public.external_stream',col,'UPDATE'))
        FROM unnest(ARRAY['status','actual_start_at','actual_end_at','expires_at','last_polled_at','updated_at']) col) AS twitch_live`;
    if (name === 'review_capabilities') {
      const [discovery]=await tx`SELECT coalesce(has_function_privilege(current_user,
        to_regprocedure('public.reserve_reverse_collaborator(text,text,integer)'),'EXECUTE'),false)
        AND (SELECT bool_and(has_column_privilege(current_user,'public.external_stream',col,'SELECT'))
          FROM unnest(ARRAY['title','description','scheduled_start_at']) col) AS enabled`;
      return { ...cap, project:'projectrefplaceholdr',reverse_collaborators:discovery?.enabled===true,
      reverse_collaborator_youtube:discovery?.enabled===true&&process.env.REVERSE_COLLAB_YOUTUBE_ENABLED==='1'&&!!process.env.YOUTUBE_API_KEYS,
      ready:cap?.role === 'grok_bot_corrections' && cap.read_only === 'off',
      unsupported:['arbitrary SQL','external identity edits','archive/ended/YouTube lifecycle writes','event metadata edits'] };
    }
    if (cap?.role !== 'grok_bot_corrections' || cap.read_only !== 'off') throw new ReviewDeferred('writer_unavailable');
    if ((name === 'review_classification' && !cap.classification)
      || (name === 'review_collaborator' && !cap.chips)
      || (name === 'review_event_membership' && !cap.events)
      || (name === 'review_twitch_live' && !cap.twitch_live)
      || (name === 'review_create_event' && (!cap.events || !cap.create_event))) throw new ReviewDeferred('operation_unavailable');

    const apply = async () => {
    if (name === 'review_create_event') {
      const a = args as Input<'review_create_event'>;
      if (!/T[1-9][0-9]*$/.test(a.event.event_tag) || new Set(a.members.map(m => m.stream_id)).size !== a.members.length)
        throw new ReviewDeferred('invalid_team_members');
      const [row] = await tx`SELECT public.review_create_stream_event(
        ${tx.json({...a.event,detection_method:'collab_overlap'})}::jsonb,
        ${tx.json(a.members)}::jsonb) AS value`;
      return row!.value;
    }
    const a = args as {stream_id:string};
    const [host] = await tx`SELECT s.channel_id, md5(jsonb_build_array(s.title,s.description,
      s.thumbnail_url,s.status,s.scheduled_start_at,s.actual_start_at,s.actual_end_at)::text) AS revision
      FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
      WHERE s.id=${a.stream_id} AND s.status IN ('live','scheduled')
        AND NOT s.is_hidden AND c.is_active AND c.review_status='approved'`;
    if (!host) return result('out_of_scope');
    if (name === 'review_snapshot') {
      const snapshot = args as Input<'review_snapshot'>;
      const [classification] = await tx`SELECT stream_type, game_canonical, resolved_topic_slug,
        md5(row_to_json(sc)::text) AS revision FROM public.stream_classification sc WHERE stream_id=${snapshot.stream_id}
          AND octet_length(stream_type)<=40 AND coalesce(octet_length(game_canonical),0)<=400
          AND coalesce(octet_length(resolved_topic_slug),0)<=200`;
      const [membership] = await tx`SELECT event_id AS expected_event_id,
        CASE WHEN octet_length(added_reason)<=200 THEN added_reason ELSE null END AS expected_added_reason,
        coalesce(octet_length(added_reason)>200,false) AS oversized,
        to_char(added_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expected_added_at
        FROM public.stream_event_stream WHERE stream_id=${snapshot.stream_id}`;
      const collaborator = snapshot.raw_name ? await tx`SELECT matched_channel_id, external_streamer_id, review_status
        FROM public.stream_collaborator WHERE stream_id=${snapshot.stream_id} AND raw_name=${snapshot.raw_name}` : [];
      const membershipSnapshot = membership?.oversized ? {status:'oversized_membership'} : membership;
      if (membership) delete membership.oversized;
      const twitch = snapshot.twitch ? (cap.twitch_live
        ? await readTwitchSnapshot(tx,snapshot.stream_id,snapshot.twitch) : {status:'operation_unavailable'}) : undefined;
      return {host_revision:host.revision, classification:classification ?? null,
        membership:membershipSnapshot ?? {expected_event_id:null,expected_added_reason:null,expected_added_at:null},
        collaborator:collaborator[0] ?? null,...(snapshot.twitch ? {twitch} : {})};
    }
    if (host.revision !== (args as {host_revision:string}).host_revision) return result('stale');
    if (name === 'review_twitch_live') {
      const outcome = await publishTwitchLive(tx,args as Input<'review_twitch_live'>);
      if (outcome.status === 'identity_changed') throw new ReviewDeferred('identity_changed; correction rolled back');
      return outcome;
    }
    if (name === 'review_classification') {
      const a = args as Input<'review_classification'>;
      const [current] = await tx`SELECT stream_type,game_canonical,resolved_topic_slug,
        md5(row_to_json(sc)::text) AS revision FROM public.stream_classification sc
        WHERE stream_id=${a.stream_id} AND octet_length(stream_type)<=40
          AND coalesce(octet_length(game_canonical),0)<=400 AND coalesce(octet_length(resolved_topic_slug),0)<=200 FOR UPDATE NOWAIT`;
      if (!current || current.revision !== a.expected_revision) return result('stale');
      if (current.stream_type === a.value.stream_type && current.game_canonical === a.value.game_canonical
        && current.resolved_topic_slug === a.value.resolved_topic_slug) return result('unchanged');
      const [mapping] = await tx`SELECT 1 FROM public.stream_classification WHERE
        stream_type=${a.value.stream_type} AND game_canonical IS NOT DISTINCT FROM ${a.value.game_canonical}
        AND resolved_topic_slug IS NOT DISTINCT FROM ${a.value.resolved_topic_slug} LIMIT 1`;
      if (!mapping) return result('unknown_mapping');
      // Keep JSON on the database side. Neither old audit data nor descriptions
      // leave through this writer. Refuse overflow rather than truncate history.
      const override = {by:'grok-second-pass',at:new Date().toISOString(),reason:a.reason,
        previous:{stream_type:current.stream_type,game_canonical:current.game_canonical,resolved_topic_slug:current.resolved_topic_slug}};
      const rows = await tx`WITH audit AS (
        SELECT raw_json || jsonb_build_object('manual_override',${tx.json(override)}::jsonb,
          'manual_override_history',coalesce(raw_json->'manual_override_history','[]'::jsonb)
            || CASE WHEN raw_json ? 'manual_override'
              AND (raw_json->'manual_override_history'->-1) IS DISTINCT FROM (raw_json->'manual_override')
              THEN jsonb_build_array(raw_json->'manual_override') ELSE '[]'::jsonb END
            || jsonb_build_array(${tx.json(override)}::jsonb)) AS next_raw
        FROM public.stream_classification
        WHERE stream_id=${a.stream_id} AND jsonb_typeof(raw_json)='object'
          AND (NOT raw_json ? 'manual_override_history' OR jsonb_typeof(raw_json->'manual_override_history')='array')
      ) UPDATE public.stream_classification SET
        stream_type=${a.value.stream_type}, game_canonical=${a.value.game_canonical}, resolved_topic_slug=${a.value.resolved_topic_slug},
        raw_json = audit.next_raw
        FROM audit WHERE stream_id=${a.stream_id} AND octet_length(audit.next_raw::text) <= 16384
        RETURNING stream_id`;
      return rows.length ? result('applied',1) : result('audit_limit');
    }
    if (name === 'review_collaborator') {
      const a = args as Input<'review_collaborator'>;
      if (Boolean(a.value.matched_channel_id) === Boolean(a.value.external_streamer_id)
        || a.value.matched_channel_id === host.channel_id) return result('invalid_identity');
      const identity = a.value.matched_channel_id
        ? await tx`SELECT 1 FROM public.channel WHERE id=${a.value.matched_channel_id} AND is_active AND review_status='approved'`
        : await tx`SELECT 1 FROM public.external_streamer WHERE id=${a.value.external_streamer_id} AND review_status='approved'`;
      if (!identity.length) return result('identity_not_approved');
      if (a.value.external_streamer_id && a.value.review_status !== 'approved') return result('external_removal_requires_operator');
      // Serializes two wrapper calls for different aliases of the same person.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`review-collab:${a.stream_id}`},0))`;
      const [current] = await tx`SELECT matched_channel_id,external_streamer_id,review_status FROM public.stream_collaborator
        WHERE stream_id=${a.stream_id} AND raw_name=${a.raw_name} FOR UPDATE NOWAIT`;
      const same = (x: unknown,y: unknown) => JSON.stringify(x) === JSON.stringify(y);
      if (!same(current ?? null,a.expected)) return result('stale');
      if (same(current,a.value)) return result('unchanged');
      const [duplicate] = await tx`SELECT 1 FROM public.stream_collaborator WHERE stream_id=${a.stream_id}
        AND raw_name<>${a.raw_name} AND (external_streamer_id IS NOT NULL OR review_status<>'rejected')
        AND (matched_channel_id=${a.value.matched_channel_id} OR external_streamer_id=${a.value.external_streamer_id}) LIMIT 1`;
      if (duplicate) return result('already_linked');
      if (!current) {
        if (a.value.review_status !== 'approved') return result('invalid_new_chip');
        const rows = await tx`INSERT INTO public.stream_collaborator
          (stream_id,raw_name,matched_channel_id,external_streamer_id,confidence,review_status,source)
          VALUES (${a.stream_id},${a.raw_name},${a.value.matched_channel_id},${a.value.external_streamer_id},1,'approved','manual:grok-review')
          ON CONFLICT (stream_id,raw_name) DO NOTHING RETURNING stream_id`;
        return rows.length ? result('applied',1) : result('stale');
      }
      await tx`UPDATE public.stream_collaborator SET matched_channel_id=${a.value.matched_channel_id},
        external_streamer_id=${a.value.external_streamer_id},review_status=${a.value.review_status}
        WHERE stream_id=${a.stream_id} AND raw_name=${a.raw_name}`;
      return result('applied',1);
    }
    const change = args as Input<'review_event_membership'>;
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`review-member:${change.stream_id}`},0))`;
    const [current] = await tx`SELECT event_id,CASE WHEN octet_length(added_reason)<=200 THEN added_reason ELSE null END AS added_reason,
      coalesce(octet_length(added_reason)>200,false) AS oversized,added_at::text AS added_at FROM public.stream_event_stream
      WHERE stream_id=${change.stream_id} FOR UPDATE NOWAIT`;
    if (current?.oversized) return result('oversized_membership');
    const [matches] = await tx`SELECT ${current?.event_id ?? null}::uuid IS NOT DISTINCT FROM ${change.expected.expected_event_id}::uuid
      AND ${current?.added_reason ?? null}::text IS NOT DISTINCT FROM ${change.expected.expected_added_reason}::text
      AND ${current?.added_at ?? null}::timestamptz IS NOT DISTINCT FROM ${change.expected.expected_added_at}::timestamptz AS ok`;
    if (!matches?.ok) return result('stale');
    if ((current?.event_id ?? null) === change.event_id) return result('unchanged');
    if (change.event_id) {
      const [event] = await tx`SELECT 1 FROM public.stream_event WHERE id=${change.event_id}`;
      if (!event) return result('missing_event');
      if (current) await tx`UPDATE public.stream_event_stream SET event_id=${change.event_id},added_reason='manual:grok-review',added_at=now() WHERE stream_id=${change.stream_id}`;
      else {
        const rows = await tx`INSERT INTO public.stream_event_stream (stream_id,event_id,added_reason)
          VALUES (${change.stream_id},${change.event_id},'manual:grok-review') ON CONFLICT (stream_id) DO NOTHING RETURNING stream_id`;
        if (!rows.length) return result('stale');
      }
    } else await tx`DELETE FROM public.stream_event_stream WHERE stream_id=${change.stream_id}`;
    return result('applied',1);
    };
    const outcome = await apply();
    // Pollers can change a host while a writable correction row is locked.
    // Revalidate without requiring forbidden UPDATE privileges on stream.
    if (outcome.status === 'applied' && 'host_revision' in args && typeof args.host_revision === 'string'
      && 'stream_id' in args && typeof args.stream_id === 'string') {
      const [fresh] = await tx`SELECT md5(jsonb_build_array(s.title,s.description,
        s.thumbnail_url,s.status,s.scheduled_start_at,s.actual_start_at,s.actual_end_at)::text) AS revision
        FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
        WHERE s.id=${args.stream_id} AND s.status IN ('live','scheduled') AND NOT s.is_hidden
          AND c.is_active AND c.review_status='approved'`;
      if (fresh?.revision !== args.host_revision) throw new ReviewDeferred('host_changed; correction rolled back');
    }
    return outcome;
  });
}
