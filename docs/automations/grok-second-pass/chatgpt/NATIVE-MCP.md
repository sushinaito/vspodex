# Native Work MCP event execution

This is the disabled migration candidate. Local tests and a bounded managed
catalog preflight establish installation prerequisites, while a live managed
Auth installation and an unattended Work run remain unverified. Historical HTTPS/Codex
evidence remains in [CLOUD-VALIDATION.md](CLOUD-VALIDATION.md).

[MCP Events](https://developers.openai.com/plugins/build/mcp-events) resumes
subscribed private ChatGPT Work chats through connected tools. The existing
Render daemon supplies the half-hour pickup and eight retained Asia/Tokyo sweep
slots. It does not depend on the inspected automation menu's hourly minimum.
Callback acceptance is delivery acknowledgment; evidence and durable review
finish remain separate gates.

Authorization is checked at each dispatch admission and product transaction.
A later revocation cannot retract an already admitted external callback. Its
continuation still needs fresh authorized tool calls; retain in-flight outcomes
instead of claiming revocation cancels a completed network send.

## Source and execution

Attach one reviewed immutable archive and trusted outer receipt to each role
chat. Its seventeen-file closure is the twelve frozen payloads, their manifest
and these four scripts in this fixed order:

1. `scripts/automation-chatgpt-review-mcp.mjs`
2. `scripts/automation-chatgpt-review-https.mjs`
3. `scripts/automation-review-runtime.mjs`
4. `scripts/automation-review-output.mjs`

The manifest pin remains
`9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279`.
The bootstrap digest is SHA-256 of JSON-serialized fixed-order `[path, SHA256]`
pairs without a trailing newline. The daemon verifies the same closure against
its clean build commit. Never use mutable working-tree hashes as authority.

Every event must retrieve the attachment into a fresh owned directory, verify
the archive and all regular-file hashes before execution, then install/verify
the unchanged runtime. Retained scratch is not authority. Actual attachment
recovery on a later event remains unproved. Recurring delivery remains off;
later-event source recovery still needs actual Work proof.

Run the native bridge with the original mode and a new private owned directory:

```sh
node scripts/automation-chatgpt-review-mcp.mjs --mode batch --ipc-dir /absolute/owned/private-run
```

The assistant services exactly one genuine `review_capabilities` request,
then one `review_claim_ready` or `review_scope`, through the named private IPC
files. Each request has a twenty-second deadline. Preserve the exact request
ID/name and native tool result; retain the actual native tool receipt separately.
A copied result file does not establish a tool invocation. Never repeat startup
after an uncertain claim or scope.

Subsequent operations use corresponding connected `review_*` tools and original
arguments, UUID, scope and deadline. OAuth credentials stay in the connected
tool service. No static gateway token or database/service credential belongs
in the shell or prompt. Separate role clients/audiences are mandatory.

[Authorized thumbnail acquisition](CLOUD-PROMPTS.md#authorized-thumbnail-acquisition)
remains the public-ID form then one canonical HQ navigation and native capture.
Thumbnail pixels are not playback frames. The original one-attempt frame helper,
independent participation evidence, full coverage, conditional correction and
readback, and honest false-finish rules remain unchanged.

## Installation and default OFF

`REVIEW_MCP_EVENTS` is absent or `off` by default. Complete explicit configuration
requires the HTTPS origin, dedicated owner UUID, distinct client UUIDs, key ID
and canonical base64 32-byte encryption key. Restricted PostgreSQL URLs stay on
Render; native execution reuses the two original max-one pools without legacy
static HTTP tokens or a worker-database fallback.

Recurring delivery has an independent opt-in: only exact
`REVIEW_MCP_CADENCE=on` with a complete native event integration installs the
existing daemon's periodic ticker. Absent, empty or `off` keeps cadence off;
other values are invalid and install no timer. Publish endpoints and qualify
connections/subscriptions with cadence off before approving recurring work.

Configured endpoints are `/internal/mcp/batch` and `/internal/mcp/scheduled`
with matching protected-resource metadata. Monitor configuration status does
not establish cloud access, subscription, execution or completion.

0121 prepares empty private Auth bindings, private JWT roles and the dedicated
consent proof/hook. 0122 prepares encrypted subscriptions, controls and outbox.
Neither migration is applied by a build or has been applied to production.

The owner consent POST first commits one private decision reservation, keyed by
the native authorization ID and bound to the verified ordinary subject, session
and SHA-256 of the two-nonce generation. Approve and deny compete for the same
key. Provider details and consent are called only after the Boolean reservation
returns true. Unknown RPC/provider outcomes retain the record and clear the
cookie; another POST or details GET is denied. Reservations have no expiry,
public reset or cleanup job. The existing eight-per-UTC-day setup admission cap
remains, and64 lifetime records close both GET and POST admission at capacity.
No database transaction spans a provider request, and no bearer/raw nonce is
stored. Capacity recovery requires a separately reviewed owner operation.

The D1 backend currently keeps native endpoints and cadence OFF. These
PostgreSQL transaction guarantees do not establish D1 reviewer compatibility;
that adapter, authoritative revocation fence and hosted D1 acceptance remain
required before native activation on D1.

The October 5 managed catalog check found that the `postgres` installer lacks
the observed OAuth SELECT and row-lock UPDATE column grant options. Migration
0121 therefore uses two fixed, execute-only security-definer helpers owned by
the existing `postgres` role. The private reviewer owner receives no direct
Auth grants. The helpers use existing read/lock authority and existing RLS
visibility; installation grants no bypass capability, impersonates no Auth
owner and changes no managed Auth table or policy. Qualified indexed reads and
native row locks preserve authorization through the product transaction.

One bounded managed metadata preflight verified all 26 required Auth columns,
row-lock authority, schema/function access and the existing installer's RLS
visibility. The managed-shaped, non-superuser local fixture passed 40 cases,
including reapplication, helper ACLs, missing-authority refusal and concurrent
native revocation. These are source-bound prerequisites and local behavior
proof, not proof of live helper installation, issuer or cloud acceptance.

## Acceptance and cutover

1. Finish fresh applicable checks of the resolved installer design
   and exact-head GPT-6 Pro review. Record finite release quota acceptance,
   then complete hosted staging/browser and production release-lock gates.
2. Prepare and approve the concrete dedicated account, two fixed clients and
   callbacks, hook, private-role and secret-delivery setup. Bound global Auth
   invocation cost. Verify actual issuer and Data API/Storage/Realtime/cross-role
   isolation before recurring activation.
3. Connect and subscribe each private Work role using genuine native tools.
   Prove callback signatures, durable storage, fresh-event source recovery and
   revocation. Source-only qualification performs no product review work.
4. Complete a finite actual role/current-image/participation/correction/readback/
   finish pilot. Retain original UUIDs, actual tool receipts, calls/bytes/network,
   incomplete outcomes and hosted readback. Never invent a production correction.
5. Follow [the existing cutover contract](README.md#production-cutover): inspect
   and stop known Cursor schedules/deliveries/owners, retire its drain, reconcile
   exact debt and switch through pull-mode.sql without counter resets/replay.
6. Set the separately approved `REVIEW_MCP_CADENCE=on` and verify one ordinary half-hour pickup
   and one retained sweep, including source, identity, evidence and durable
   finish. These actual outcomes establish recurring production acceptance.

For rollback, disable event emission and reject native admission first. Retain
in-flight receipts and reconcile ownership through the README queue contract.
Do not restore exhausted Cursor delivery or erase counters/debt.

## Quota impact

- Meters: existing Render bandwidth/build/runtime, Supabase Auth/queries/egress/
  connections/storage, Cloudflare release caches and ChatGPT/browser usage.
- Expected delta: 48 pickup plus eight sweep opportunities/day, initially one
  callback attempt per eligible slot with no catch-up. Off-slot ticker checks
  use memory. Startup remains 112 product calls/day before unchanged review
  work. One tools list/run measures 865,008 batch and 126,072 scheduled response
  bytes/day; discovery/control/delivery consumes additional headroom. No new
  service or provider allowance is introduced.
- Guard/measurement: durable per-role controls cap 256 committed attempts and
  1 MiB response/day. Failed/unknown reservations remain charged; whole-SQL
  cancellation can roll back counters. Product responses retain 4 MiB batch and
  8 MiB scheduled caps, with independent operation, outbox and claim/run limits.
  These limits do not bound all emitted network/provider bytes.
- Consent setup: default OFF adds no hosted calls. An approved POST replaces
  one binding RPC with one bounded reservation RPC; setup admission stays eight
  per UTC day and private decision storage stops at64 lifetime rows. No recurring
  cleanup, extra service or provider retry is introduced.
- Remaining: actual request cardinality, global hook frequency, automatic
  browser bytes, source retention and provider headroom need finite measurement
  and acceptance. Recorded Supabase overage supplies no assumed headroom.
  Disabled local preparation adds no recurring hosted work. This document
  authorizes no release, security setting, credential, migration or activation.
