# D1 reviewer runtime candidate

This package supplies the existing scheduled and webhook reviewers with the complete named D1 interface. It is a candidate for the full database migration. The current saved automations and .cursor/environment.json still install their PostgreSQL v1 release; this change does not activate a server endpoint or update an automation.

Candidate SHA-256: f97d6d032407d894d78430ed5183a85bb62c271de6dcb505de45dc807f31fa39

The matching frozen source is ../releases/f97d6d032407d894d78430ed5183a85bb62c271de6dcb505de45dc807f31fa39. It contains the two prompts, operation reference, captured read schema, both fixed HTTPS clients, their shared engine, and the existing frame, coverage and daily-log helpers. No PostgreSQL driver, SQL file, reverse-query adapter or Twitch Python helper is installed.

Use the generated bootstrap, rather than pasting a prompt from the current checkout. It verifies every file before printing the operation reference and the selected task instructions. It returns a physical REVIEW_RUNTIME_DIR path so Node's entrypoint checks work through filesystem aliases. Execute clients and helpers only from that directory. Existing installed releases are verified and never overwritten.

## Prepare or verify a candidate locally

Node 24 is used for repository validation. The installed clients/helpers require Node >=22.14 and their documented existing Chrome capability.

~~~sh
node scripts/automation-review-d1-runtime.mjs --manifest
node scripts/automation-review-d1-runtime.mjs --freeze /absolute/path/to/local/releases
node scripts/automation-review-d1-runtime.mjs --check
~~~

The manifest covers current candidate documents plus the exact client/helper source bytes. Regenerate it only after reviewing and testing those source changes; freezing creates a new hash directory. Keep earlier installed releases. --check also verifies that the corresponding frozen release exists in this repository.

SCHEMA.json comes from SCHEDULED_READ_TABLES, CURSOR_READ_TABLES and CURSOR_READ_ENUMS. The runtime tests compare it exactly to those source contracts; new tables receive no implicit permission. After a reviewed metadata change, regenerate it locally:

~~~sh
node --input-type=module <<'SCHEMA'
import {writeFileSync} from 'node:fs';
import {SCHEDULED_READ_TABLES} from './packages/db/src/d1/scheduled-read-tables.ts';
import {CURSOR_READ_TABLES,CURSOR_READ_ENUMS} from './packages/db/src/d1/cursor-read-tables.ts';
writeFileSync('docs/automations/grok-second-pass/d1/SCHEMA.json',
  JSON.stringify({version:1,scheduled:SCHEDULED_READ_TABLES,batch:CURSOR_READ_TABLES,enums:CURSOR_READ_ENUMS},null,2)+'\n');
SCHEMA
~~~

## Install during the verified migration rollout

Run these only after full runtime composition, exact-head review, hosted staging, permission and cost gates. Preserve each existing schedule, model, active state, research allowance and notification connection. Install and replace the saved bootstrap together; never combine the v2 clients with PostgreSQL prompts. The server reports ready=false, with mode=report-only, unless the worker sets REVIEW_NATIVE_WRITES to on or report-only; the candidate explicitly stops ordinary work at ready=false.

~~~sh
node scripts/automation-review-d1-runtime.mjs --install "$HOME/.local/share/tsukimi-review" f97d6d032407d894d78430ed5183a85bb62c271de6dcb505de45dc807f31fa39 docs/automations/grok-second-pass/releases/f97d6d032407d894d78430ed5183a85bb62c271de6dcb505de45dc807f31fa39
node scripts/automation-review-d1-runtime.mjs --bootstrap f97d6d032407d894d78430ed5183a85bb62c271de6dcb505de45dc807f31fa39 SWEEP
node scripts/automation-review-d1-runtime.mjs --bootstrap f97d6d032407d894d78430ed5183a85bb62c271de6dcb505de45dc807f31fa39 BATCH-LIVE
~~~

Scheduled uses SCHEDULED_REVIEW_URL/TOKEN and grok_second_pass authority. Batch uses CURSOR_REVIEW_URL/TOKEN and cursor_batch_reviewer authority with current ownership. The clients accept neither role selection nor raw SQL. Provision credentials through the existing secret mechanism at rollout; do not put them in this package. Mode can become more restrictive, never override a server report-only decision.

## Server write gate

In D1 mode the worker's reviewer writes are closed by default. Only REVIEW_NATIVE_WRITES=on (exact value, worker environment) opens them for all three native endpoints: scheduled, batch and the Grok corrections MCP. Unset, empty, off or any other value keeps capabilities at ready=false with mode=report-only (read_only=on for the corrections MCP) and refuses mutate, create_event and upsert_twitch with HTTP 403 review_report_only, or a correction write tool with writer_unavailable, before any database statement. Reads are unchanged.

REVIEW_NATIVE_WRITES=report-only (exact value) is the soak state: scheduled and batch capabilities report ready=true with mode=report-only, so v2 runs proceed with reads, lookups and batch claim/finish and propose corrections, while the server still refuses every product write. The Grok corrections MCP stays read_only=on and ready=false (proposal-only), as on PostgreSQL.

The worker sends Cursor batches only when CURSOR_REVIEW_BATCH_ENABLED=true and the scheduled and batch reviewers are ready (on or report-only); otherwise dispatch is held and no Cursor run is spent. The worker's /monitor shows reviewers as {writes, ready}, with writes on, report-only, off or invalid; startup logs a warning for an unrecognised value or held dispatch.

Set report-only or on together with the tokens and CURSOR_REVIEW_BATCH_ENABLED=true only after the v2 install. Unset it (or set off) to close writes and hold dispatch again without removing tokens. PostgreSQL mode ignores the setting.

Validate the saved bootstrap/pin and the exact endpoint capabilities before observing a normal run. Record real coverage, committed corrections, receipts and usage; a green build or model run-level Succeeded label does not prove a completed review. Coordinate rollback with the database/writer cutover; changing only the prompt cannot undo D1 writes.

## Local verification

~~~sh
node --test --test-concurrency=1 scripts/automation-review-d1-runtime.test.mjs scripts/automation-review-runtime.test.mjs scripts/automation-cursor-client.test.mjs scripts/automation-scheduled-client.test.mjs
node --test --test-concurrency=1 scripts/d1-migration/scheduled-transport.test.mjs scripts/d1-migration/cursor-writer.test.mjs
~~~

The first group installs the frozen package in isolation, runs both copied clients over real local TLS, checks pure evidence helpers and rejects tampered files. The second executes those installed clients against the actual native handlers and real local workerd/D1, with synthetic data and PostgreSQL source oracles. Neither group uses hosted databases or provider credentials. These are component and packaging gates; full application and hosted migration verification remain separate.

Quota impact:
- Meters: local CPU/disk for this uninstalled candidate; no hosted database query, deployment or schedule change.
- Eventual delta: one no-database capabilities HTTP request per existing invocation. The current source-policy exact-pair check is available as one bounded native operation per invocation, with no provider calls or extra run. Fixed instructions increase by 16,250 bytes per scheduled run and 15,660 per batch versus the currently installed v1 release, excluding variable evidence/receipts and selectively read schema. Eight scheduled plus 24 webhook invocations add 505,840 instruction bytes; this is a cohort, not an execution-day ceiling or a billing estimate.
- Guard/measurement: existing run cadence and research budgets, explicit finite requests, shared cached-discovery admission, immutable receipts and isolated TLS/workerd tests. Hosted aggregate performance/cost and model-usage headroom must be assessed before activation.
