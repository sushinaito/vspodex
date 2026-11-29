# D1 reviewer operation reference
Candidate transport for the full database migration. Installed by a pinned v2 release only.

---

Use only the client matching this task. All requests are UTF-8 JSON on stdin, with no command-line arguments. Keep credentials in the existing named environment variables, never in a request file, command line, output or log.

| Task | Client under REVIEW_RUNTIME_DIR | Protocol | Environment |
| --- | --- | --- | --- |
| Scheduled sweep | client/automation-scheduled-client.mjs | tsukimi-scheduled-review/v1 | SCHEDULED_REVIEW_URL, SCHEDULED_REVIEW_TOKEN |
| Webhook batch | client/automation-cursor-client.mjs | tsukimi-cursor-review/v1 | CURSOR_REVIEW_URL, CURSOR_REVIEW_TOKEN |

The URL must be HTTPS, with the fixed /internal/scheduled-review or /internal/cursor-review path respectively, and no credentials/query/fragment. Node verifies certificates and hostnames. No proxy, redirect, implicit capability request, retry, pagination or fallback is performed by the client. Use Node >=22.14. Clients use only standard libraries; no database driver or package installation. The server owns all database transactions and permission checks. Never use raw SQL, an alternative database connection, or a broader connector.

Invoke one admitted request with: node "$REVIEW_RUNTIME_DIR/client/automation-scheduled-client.mjs" < /absolute/request.json (substitute the batch client for a batch). Write JSON with a serializer; do not interpolate untrusted titles/evidence into shell commands. The client makes one POST, with a 20-second total deadline, 5-second stdin deadline, <=1 MiB+1 KiB request and <=256 KiB scheduled/64 KiB batch response. Each endpoint admits at most two in-flight calls. Keep the existing finite review/research budgets; a smaller page is not a new allowance. Serialize operations whose results or ownership depend on previous operations.

Success is the exact envelope {protocol,result}. Interpret result by operation; HTTP200 or exit0 alone does not mean a correction or completed review. Client errors include outcome=not_attempted|rejected|unknown and retry=false. Exit2 means local validation/configuration failed, exit1 a recognized server rejection, exit3 an uncertain result. Do not replay a mutation, claim or finish after uncertainty. Preserve committed partial work; a later separately justified narrow read may establish state within budget but cannot authorize replay of the old command. A capability or validation error is not an empty result. Stop/defer instead of switching roles or widening grants.

At run start, explicitly call capabilities once with only protocol and operation. Require storage=d1, the expected role (grok_second_pass or cursor_batch_reviewer), evidence_reads=true, ready=true, the task's named operations and a recognized mode=write|report-only. ready=false is a configuration/migration gate, not permission to continue via another backend. A configured REVIEW_MODE may only make the effective mode more restrictive; either side's report-only forbids product writes. Unrecognized settings stop the run. Scheduled report-only allows scope/read/lookup and the same bounded cached discovery accounting; batch report-only also requires claim/finish lifecycle bookkeeping. Do not claim that report-only performs literally zero accounting writes.

Every batch operation except capabilities MUST include this run's lowercase full batch_id and fresh owner_id. Scheduled requests MUST NOT include them or a role field. No operation accepts SQL, connection details, role selection or an arbitrary URL.

### Scope and lifecycle

Scheduled: {"protocol":"tsukimi-scheduled-review/v1","operation":"scope"} returns {stream_ids,observed_at}. Save the COMPLETE list once: all visible live/scheduled streams, including far-future schedules, up to4096. Overflow is failure/incomplete coverage, never a truncated full sweep. observed_at is the database capture time, useful for bounded time-debt predicates; it does not renew provider evidence.

Batch: claim returns status=claimed with stream_ids and lease_until, or status=unavailable. Generate owner_id once; call claim once, before other data/research. Only claimed proceeds. Compare the exact set to the supplied payload. On mismatch, request finish with succeeded=false. scope revalidates current ownership and returns the authoritative stream IDs; it does not renew the lease. All owned operations recheck authority. Never restart/renew an owner to work around expiry.

Finish has succeeded:boolean and returns a boolean acknowledgment. Record requested_succeeded separately from acknowledged. Request true only after the coverage checker and every required correction/readback pass. Request false for incomplete work. Acknowledged true with requested false records a FAILED review; false means lost ownership. Unknown acknowledgment stays unknown with no replay. Scheduled sweeps have no claim/finish operation.

### Projected evidence and exact pagination

The verified SCHEMA.json in this bundle lists the captured permitted tables, columns, types, primary keys and enum values for each role. Load only the needed local table entry; do not query database catalogs or assume new tables are granted. All filters execute on the server. No joins, expressions, offsets, custom sort, OR trees or aggregate SQL are accepted.

read takes query={table,columns,where,limit?,after?}. columns contains1..32 distinct allowed column names. where contains1..8 AND predicates: {column,op:"eq|lt|lte|gt|gte",value} or {column,op:"in",values:[...]}. IN accepts1..64 values; the whole query permits at most80 bound filter values. Equality includes null. Ordered comparisons require an ordered native scalar; batch text ranges are unsupported. limit is1..64, default64. Input <=16 KiB; a page's rows <=48 KiB. Query by exact scoped IDs or narrowly evidenced keys. Oversized pages fail intact: narrow projection/page size in a new explicit read, never treat an error as completion.

Responses are {rows,column_types,next}. Rows are in primary-key order. Pass next unchanged as after with the same table/projection/predicates. For batch next is a UUID string or null; for scheduled next is an object containing EVERY primary-key component, or null (including single-key tables). Never derive a cursor from a timestamp, first row or lossy number. Stop at next=null. Pagination is explicit and remains inside the original scope/bytes/run limits. Do not label one successful page or chunk as complete.

Use1/0 for boolean wire values and filters. Preserve all timestamp digits and UTC offsets as returned, especially expected_updated_at/added_at. Signed64-bit integers in scheduled output are decimal strings, not JS numbers. JSONB and arrays are JSON TEXT strings in both readers; do not parse through ordinary JS numbers and corrupt audit values. For lossless audit edits in Node, JSON.parse(text,(_key,value,context)=>typeof value==="number"?JSON.rawJSON(context.source):value) followed by JSON.stringify preserves number lexemes; modify only the authorized override/history fields. Keep unrelated fields. Do not reinterpret SQL null as the text "null". Responses' column_types and the bundled schema distinguish these values. No automatic timestamp refresh or numeric rounding is evidence.

Examples below use synthetic UUIDs; substitute the IDs and old values actually read for this run. Add batch_id/owner_id and change the protocol for batch use.

~~~json
{"protocol":"tsukimi-scheduled-review/v1","operation":"read","query":{"table":"stream","columns":["id","title","status","scheduled_start_at","thumbnail_url"],"where":[{"column":"id","op":"in","values":["00000000-0000-4000-8000-000000000001"]}],"limit":64}}
~~~

For scheduled time debt, use separate reads: external_stream status=live AND expires_at<scope.observed_at, and visible scheduled stream IDs with scheduled_start_at<scope.observed_at. Do not dump all historical expired text. Fetch wide descriptions separately, by the exact scoped IDs, in smaller projected pages when necessary. Reuse compact joined evidence locally; do not duplicate descriptions per collaborator.

lookup_identities takes query={table,columns,fields,terms,match,case_sensitive?,where?,limit?,after?}. terms contains1..4 strings of1..512 Unicode scalars; match is exact or contains (literal substring, no wildcard or regex). case_sensitive defaultsfalse with the pinned PostgreSQL text profile. Other read limits and role-specific cursors apply; where may be empty for this named lookup. Supported search fields:
- channel: display_name,slug,aliases,x_handle,sub_x_handle.
- channel_platform_link: platform_channel_id,platform_handle.
- external_streamer: raw_name,display_name,aliases,platform_handle,platform_channel_id,channel_url,secondary_handle,secondary_channel_id,secondary_channel_url.

~~~json
{"protocol":"tsukimi-scheduled-review/v1","operation":"lookup_identities","query":{"table":"external_streamer","columns":["id","review_status","platform","platform_channel_id","platform_handle"],"fields":["raw_name","aliases"],"terms":["Verified participant name"],"match":"exact","limit":17}}
~~~

### Conditional corrections

mutate takes mutations:[...] with1..48 uniquely targeted commands in one atomic server transaction. Commands:
- insert: {table,operation:"insert",values}. No key or expected.
- update: {table,operation:"update",key,values,expected}.
- delete: {table,operation:"delete",key,expected}. No values; only stream_event_stream.

All expected fields must equal the values actually observed, including null and full timestamps. Include the old fields relevant to the decision; do not omit them to force a stale correction. Every command must affect exactly one direct row or the entire group rolls back. An insert conflict is not a silent update; narrowly establish existing state. Input <=1 MiB; native transaction <=5seconds; response <=64 KiB. {changed,rows} reports the direct count and each primary identifier. Verify changed equals command count and then read the exact resulting fields. This receipt alone does not establish an effective rendered chip.

Keys: stream_classification uses {stream_id}; stream_collaborator uses {id} or {stream_id,raw_name}; external_streamer uses {id}; external_stream uses {id} or {platform,platform_video_id}; stream_event uses {id}; stream_event_stream uses {stream_id}. Batch writers require both old/new affected streams within the current owner scope. Related reads and a global identity lookup confer no extra stream write scope.

Permitted writes retain the source role:
- stream_classification UPDATE only stream_type,game_canonical,resolved_topic_slug,raw_json.
- stream_collaborator UPDATE only review_status,matched_channel_id,external_streamer_id. INSERT only stream_id,raw_name,matched_channel_id,external_streamer_id,confidence,review_status,source; source is forced to manual:grok-review. Use confidence=1 only after verification.
- external_streamer INSERT/UPDATE the columns in the bundled schema; preserve identity, approval and other-stream impact rules.
- external_stream INSERT/UPDATE the columns in the bundled schema; preserve exact platform/broadcast evidence and old/new host scope.
- stream_event INSERT only id,slug,title,event_tag,detection_method,starts_at,ends_at,created_at,updated_at. Use create_event for a new event, never a parent-only insert.
- stream_event_stream INSERT/UPDATE stream_id,event_id,added_reason,added_at, or DELETE a verified orphan attachment.

No stream writes, collaborator deletion, event UPDATE/DELETE, banner/description mutation, private table access or permission escalation. Expected values may include other readable columns as guards; they are not permission to update them. New collaborator rows need a verified link; never send both link columns null. Keep source raw_name/confidence/provenance untouched on existing rows.

~~~json
{"protocol":"tsukimi-scheduled-review/v1","operation":"mutate","mutations":[{"table":"stream_collaborator","operation":"update","key":{"id":"00000000-0000-4000-8000-000000000003"},"expected":{"review_status":"pending","matched_channel_id":null,"external_streamer_id":"00000000-0000-4000-8000-000000000002"},"values":{"review_status":"approved"}}]}
~~~

This shape is illustrative; an external-linked row-status edit alone is usually ineffective. Run the unchanged chip assessment and honor the editorial rules before choosing a real correction.

### Atomic event, Twitch and cached discovery

create_event takes event={id,slug,title,detection_method,event_tag?,starts_at?,ends_at?} and members:[{stream_id,expected_event_id,expected_added_reason,expected_added_at},...]. All four member fields are required; orphan expectations are null. Members must be1..64 distinct streams, total event+members <=64 KiB. Only status=applied with changed equal to member count is an applied correction. Parent and manual:grok-review attachments commit atomically. busy/stale/conflict/out_of_scope or transport errors remain unresolved; never refresh old expectations or create a new slug to replay the old decision.

upsert_twitch takes evidence={host_id,external_id,broadcaster_id,handle,broadcast_id,started_at,observed_at,expected_updated_at,title,thumbnail_url}, <=8 KiB. It preserves the existing source eligibility, primary/secondary Twitch slot, host chip, five-minute observation, actual-start+36h expiry, newer-observation and duplicate live/VOD guards. Use the actual upstream observation time and exact old updated_at (null only when absent). It returns status=applied with a row, or deferred; deferred/unknown is not a correction. Read back the exact live row and chip destination. No public provider query is hidden in this operation.

find_collaborators takes stream_id and optional suspects:[0..2 verified UUIDs]. Scheduled requests also require the single fresh run_id generated for the entire sweep; batch uses its owner_id automatically, with no run_id field. One attempt per run, shared20cached lookups/Pacific day, no YouTube search/API enabled, <=8 KiB result. Preserve lookup_budget_denied,run_budget_exhausted,out_of_scope,errors and unknown outcomes as limitations; never generate another run UUID or use a broader helper to evade admission. Other unresolved hosts become reverse=budget_deferred.

party_recheck takes stream_id,external_id,peer_id: exactly one host, approved external identity and peer stream. Scheduled requests also use the same run_id as the entire sweep; batch requests use batch_id/owner_id and omit run_id. It permits one extra fresh pair attempt per run, separate from cached discovery. The attempt remains spent on denial, error, null or unknown outcome; do not change run IDs, retry or widen the pair. This operation reads current evidence without a provider request or ordinary lookup charge. Batch ownership, claimed host and lease are checked in the same database snapshot and again at the final result; an expired owner is an error, not a completed check.

Its result is the exact bounded discovery snapshot {host,candidates,suspects,truncated,observedAt}, null for absent/inconclusive/over-bound data, or {status:"run_budget_exhausted",complete:false,candidates:[]} for a spent attempt. Successful evidence is at most4096canonical JSONB bytes, excluding the transport envelope, with at most two host/peer streams and no recent-candidate sweep. The host revision alone proves neither peer title freshness nor session membership. Evaluate the title observation, complete party clause, approved mapping/name ambiguity, ordered hostAliasUnambiguous flags, actual live overlap, fresh small shared event and absence of a competing POV under the reliability instructions. Missing/stale/truncated/conflicting evidence stays inconclusive; the operation neither approves a correction nor refreshes provider timestamps.

~~~json
{"protocol":"tsukimi-scheduled-review/v1","operation":"party_recheck","stream_id":"00000000-0000-4000-8000-000000000001","external_id":"00000000-0000-4000-8000-000000000002","peer_id":"00000000-0000-4000-8000-000000000003","run_id":"00000000-0000-4000-8000-000000000004"}
~~~

Frame capture and coverage remain local helpers. Use one shared run UUID for scheduled frame/discovery or the batch owner_id. Their existing20second/2image/8MiB observed-network and whole-scope coverage limits remain. Evidence integrity cannot prove visual inspection or participant identity. Never fabricate checked receipts.
