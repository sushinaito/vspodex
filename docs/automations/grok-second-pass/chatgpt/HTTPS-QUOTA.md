# PostgreSQL HTTPS migration quota assessment

Prepared before gateway activation, 2026-10-04 UTC. This replaces the raw
PostgreSQL cloud transport proposal: the selected executor has no supported
route to public PostgreSQL. The existing Render daemon supplies a restricted
HTTPS interface; no additional service or instance is created. Code remains
inert unless both isolated reviewer connections and distinct tokens are present
and `REVIEW_POSTGRES_WRITES` is explicitly `on` or `report-only`.

## Baseline and limits

One bounded read-only production measurement, with a three-second statement
timeout and at most4,097 scope rows, returned PostgreSQL17.6,39 visible approved
live/scheduled host streams, and60,391 bytes across their titles, descriptions
and thumbnail URLs. This is483,128 bytes/day for eight complete snapshots,
before JSON/SQL envelopes, classifications, collaborators, identity impact,
events, cached discovery and readback. It is a sample, not a worst-case bound or
evidence of remaining allowance. No platform text or identifiers were exported.

Render's hourly `bandwidth_usage` observations for the24 complete hours from
2026-10-03T14:00Z through2026-10-04T14:00Z total743.010984MB; the extra end-boundary
partial point is excluded. Observed hourly CPU was0.01137–0.03172 cores and
memory147.1–203.2MB. The service is one existing free instance, auto-deploy off.
These resource observations do not establish current monthly billing balance.
The dated5GB/month Render allowance and promotional-credit remediation require
fresh billing verification before material activation; historical credit is
not assumed to remain available. Supabase cycle/headroom and shared ChatGPT
usage also require current verification. Unknown values are not zero usage.

## Recurring replacement and hard bounds

Preserve the eight existing sweeps at09/12/15/18/20/21/22/23JST. Add48 lightweight
pickup opportunities/day, with one fresh owner and at most one atomic claim
per opportunity. Preserve24 batch starts/UTCday,64 IDs/batch, two rounds/group,
and the fixed30-minute lease starting at claim. A scheduled run has one fixed
60-minute ledger deadline, eight starts/UTCday; UUID changes cannot renew a run.
Scheduler delivery is best effort: the finite cloud callback was140.589 seconds
late. Leases and quotas use database time rather than requested delivery time.

Each bootstrap calls capabilities once, then scope or claim once. Thus an empty
day has `(48+8)×2=112` HTTP operations before actual review operations. The old
raw-driver392-statement estimate is **not** the HTTPS estimate. The gateway adds
short committed admission accounting, role checks and response accounting;
The restricted TLS fixture measured capabilities16 SQL statements/10 query
frames/66 non-null PostgreSQL DataRow value bytes/393 HTTP envelope bytes;
scheduled two-ID scope18/12/200/237; empty pickup17/11/111/73. Exact UTF-8 value
bytes exclude PostgreSQL/HTTP/TLS framing. Therefore quiet startup traffic is
`56×16 +48×17 +8×18 =1,856` SQL statements/day (1,184 query frames), before
review work. Scope/cardinality bytes remain traffic-dependent. Confirm these
samples against the finite hosted pilot. Do not claim the old drain's2,880 daily SELECTs were
removed until `CURSOR_REVIEW_BATCH_ENABLED` is disabled and verified live.

Migration0120 enforces durable, role-bound limits across calls and restarts:

| Meter | Scheduled | Batch |
| --- | ---: | ---: |
| HTTP admission requests/UTCday |1,024|1,536|
| Run requests |128|64|
| Successful response bytes/UTCday |8MiB|4MiB|
| Successful response bytes/run |1MiB|512KiB|
| Started runs/UTCday |8|24|
| Fixed run deadline |60min|existing30min claim lease|

Combined successful Render reviewer responses are at most12MiB/day:
`12×30=360MiB/month` (about0.35GiB), excluding TLS/HTTP framing and bounded error
responses. This limits charged JSON envelopes from Render to the reviewer;
**it is not a Supabase egress ceiling**. PostgreSQL has already sent product
results when `charge()` runs. A rejected charge rolls back product changes,
but cannot undo transferred bytes.

For the intended cadence,112 startup operations leave at most2,448 of the2,560
daily admissions for review operations. A conservative read/lookup-only mix can
return49,251 non-null PostgreSQL DataRow value bytes per call: the49,152-byte
SQL page accounting allows up to62 additional `jsonb_agg` separator bytes,
plus the boolean and36-byte next-page UUID. Thus
`2,448×49,251=120,566,448 bytes/day`, about115MiB/day or3.37GiB/30days, before
owner/role proofs, scopes, other operations, SQL errors and protocol/TLS framing.
If all1,440 remaining batch admissions are reads, repeated owner/config proofs
alone add up to7,580,160 value bytes/day (about7.23MiB). This is an intentionally
conservative operation mix, not expected consumption or the complete SQL-byte
ceiling. The39-stream snapshot above and local fixture samples describe the
expected small path; the hosted pilot must measure the actual mix and provider
dashboard delta. Do not substitute the successful HTTP ledger for that measure.

For admitted requests only,2,560 conservative160-byte error envelopes add at
most409,600 bytes/day. Requests rejected before successful admission are outside
that count. In particular, authenticated admission denials still perform role
proof and denial SQL; the counter does not impose a daily ceiling on all database
attempts. Unauthenticated transport denials do not enter the store. Existing
two-in-flight and body limits bound concurrency and payload size, not requests
per day. The finite scheduler/no-retry contract bounds intended traffic;
arbitrary additional traffic has no claimed absolute daily byte ceiling here.

Recurring activation remains gated on Supabase/Render headroom and a finite
hosted pilot that records database transfer as well as HTTP ledger bytes.
The Supabase organization Usage UI observed2026-10-04T15:59Z reports8.268/5GB
uncached egress(165%) in the September11–October11 cycle and0.455/0.5GB database
size(91%). Its prior-cycle egress warning gives a grace deadline ofOctober24.
This establishes no available egress headroom and requires quota remediation or
explicit owner acceptance before material recurring activation. It does not
authorize an upgrade. The receipt is `ui/supabase-usage-20261004T1559Z.png` in
`output/automation-cloud-review-pull/`. This was a read-only dashboard check,
not a hosted product query. Render's current monthly balance is still unknown.

Use two persistent restricted pools, each max1 connection, encrypted verified
TLS, patched postgres.js with `max_pipeline:0`, no idle recycling. Arrays,
timestamps and JSON are explicitly transported losslessly; disabling type
introspection is permitted only while every such returned field has an explicit
native/text encoding, proven in real PostgreSQL tests. No worker/admin credential
fallback, public SQL, arbitrary queries, or broader grants are available.

Scope IDs, read/lookup projections, predicate cardinality and page rows have
SQL bounds before transfer. The classification projection now withholds all
old fields above49,152 aggregate SQL bytes before transfer. The exactb4717391
real-PostgreSQL suite passed the512,000-byte regression with unchanged native
row/audit. These guards bound individual result families,
not the entire gateway's daily Supabase bytes. Oversize data fails intact; it
cannot count as complete coverage. Response charging occurs before the product
transaction commits, while failed product work still retains committed request
admission. Exhaustion remains incomplete and batch finish requests false when
possible; never replay uncertain mutations, claims or finish requests.

No additional YouTube/Gemini/Grok allowance, live-frame session, per-person
research budget, keeper or notification cadence is added. Public thumbnail
traffic moves to the cloud executor. Existing provider research limits and the
shared20 cached lookups/Pacificday remain. Native cloud schedules spend shared
ChatGPT usage; the finite pilot must measure it before recurring activation.

## One-time validation and release

Local tests use owned disposable PostgreSQL/TLS/HTTP fixtures and spend no
hosted meters. Existing CI runs atc849 and60d2 spent the ten-minute job and
were canceled31seconds into the final PostgreSQL step after all earlier checks
passed. Full workspace/script tests consumed6m23s, build1m07s, and applicable
PostgreSQL suites still required their finite execution. The HTTPS integration
adds the same owned fixture to that existing lane. Exactb4717391 CI37214449991
passed all earlier steps, but failed after12m57s on a Docker-NAT fixture
assertion: a loopback-published container has a container-private server address.
The assertion must be corrected; this is an actual failure, not a billing or
timeout fallback. The final ledger suite did not run. PostgreSQL began10m23s
after job start, so13minutes leaves only2m37s for its existing5minute step.
Keep that step bound and allow16minutes for the one complete job (10m23s+5m
plus37s cleanup allowance). The13→16 adjustment adds at most3runner-min/revision,
6over the initial10minute cap; no workflow, parallel job or schedule is added.
At two further exact-head revisions this is at most6additional ceiling minutes
relative to13, not promised runtime spent. Record the revised-head run duration;
do not retry unchanged CI. Actual assertions must pass and excluded D1 suites
remain excluded. The baseline read above used one bounded DB request; three public
thumbnail acceptance requests (one prior snapshot, one fresh unknown-policy
attempt and one fresh enforced-policy attempt) produced zero image bytes. One unattended native
callback was retained and disabled. No production queue claim, gateway token,
migration, schedule or deployment has been activated.

The release requires one local build/staging Cloudflare deployment and one
production deployment after reviews and browser checks, plus one explicit
Render deployment for changed worker inputs. Count prerendered KV entries in
each artifact, inspect current release state first, and measure the traffic-
dependent cold-cache burst. Do not add deploys or retry full pilots without new
evidence. A finite hosted gateway pilot must record the exact commit/environment,
two role proofs, actual thumbnail inspection, scoped read/CAS/readback, stale
and wrong-owner rejection, honest false finish and byte/request accounting.

Quota impact:
- Meters: Supabase queries/egress/connections, existing Render bandwidth/builds,
  Cloudflare release/KV/cold caches, shared ChatGPT usage, existing research APIs.
- Expected delta: existing review replacement plus112 quiet-day HTTPS operations;
  successful HTTP responses capped12MiB/day, two restricted persistent
  connections, no new service or provider allowance. The conservative admitted
  read/lookup mix alone is about3.37GiB/30days before other SQL/protocol costs;
  actual SQL delta/pilot costs and current headroom remain pending.
- Guard/measurement: SQL scopes/bytes and0120 durable caps; local concurrent
  limit/rollback tests; intended finite cadence/no retry, concurrency/body
  limits; fresh billing checks, finite exact-head cloud pilot, live
  drain-retirement proof and release receipts before recurring activation.
