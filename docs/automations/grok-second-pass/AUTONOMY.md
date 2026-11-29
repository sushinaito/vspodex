# AI-owned editorial review

The owner reaffirmed on September 25, 2026 that routine automation decisions
must be performed by the AI agents without a human review loop. The 09:00
Cursor run verified dashu's public Twitch account and stream participation,
then reported "pending human queue review". A pending identity is a decision
for the reviewer, not a request for the owner to approve it.

`runtimeBootstrap()` now includes this operating policy in the saved dashboard
instructions. Both scheduled and batch bootstraps use the same policy. Existing
immutable bundles and their integrity checks remain byte-for-byte unchanged;
this policy does not install executable code, grant permissions, or change
report-only mode. The existing `grok_second_pass` role file and migration 0074
already grant identity INSERT/UPDATE to the respective Cursor reviewers.

The agent must verify the exact account, actual participation and linked-row
impact before conditionally approving an encountered pending identity. It must
verify the result. Offline participants are eligible; unresolved identities,
credits and lookalikes are not. Persisted rejections retain their separate new
evidence requirement. A no-op collaborator row-status edit is not proof that
the identity approval decision has been completed.

Unresolved work retains the existing AI recovery owner and ordinary schedule,
with precise evidence/capability/budget blockers. There is no invented human
queue, forced approval, additional run, permission change or batch replay.

## Quota impact assessed before editing

- Classification: bounded recurring prompt input and supported identity writes.
- Meters: Cursor model input; existing Supabase reads, writes and result bytes;
  existing GitHub CI and the required single staging deployment/smoke gate.
- Baseline: eight scheduled sweeps/day; existing batch dispatches are limited
  to 24 per UTC dispatch date. Three research calls/person and the existing
  GitHub findings/playback bounds remain. Dispatch accounting does not limit
  executions by calendar date: an unexpired 30-minute batch lease can carry a
  prior date's dispatch into a later execution date. JST dates also differ from
  the UTC dispatch reset. Include actual carry-in invocations when reporting
  execution-day usage; 32 invocations is an accounting cohort, not a daily cap.
- Prompt delta: <=2.5 KiB/invocation × a 32-invocation cohort = <=80 KiB
  for that cohort, before tokenization/cache.
  Total bootstrap remains <=6 KiB; no model-call or schedule increase.
- Additional compact results per invocation: <=4 identities × (4 KiB of
  linked-impact evidence + 512 bytes of write/readback) = <=18 KiB, before
  protocol overhead. A 32-invocation cohort therefore permits <=576 KiB of
  these results and <=128 pending-identity approvals. These are cohort totals,
  not guaranteed execution-day ceilings. Reuse existing reads where possible.
  At most four pending-identity approvals/invocation; no queue-wide scan.
  The 17th linked row or byte overflow prevents approval from partial evidence.
- Headroom: exact current provider usage is unknown; the owner authorized
  current-cycle Supabase grace on September 22. These bounds add no service,
  poller, platform API allowance, deployment cadence or paid resource.
- Verification: existing real-bootstrap tests execute both generated preflights
  and reject corrupted helpers, check prompt bytes, and verify the unchanged
  frozen manifest. Reload each saved dashboard prompt and compare exact text.
  Observe normal runs; installation alone is not a claim of behavioral success.

## Installation

Generate SWEEP/BATCH-LIVE bootstraps with the currently installed manifest hash.
Save them in the eight existing scheduled reviewers and existing production
batch reviewer. Preserve each automation's active state, schedule, model,
repository, tools and connections. Do not test by launching another full sweep.
Record saved-text verification separately from the next ordinary run's outcome.

## September 25 installation receipt

All nine existing production Cursor bootstraps were saved and independently
reloaded through the dashboard. Full editor text matched the generated prompt.
The only changed field was Agent Instructions; enabled state, model, schedule,
repository and attached GitHub connection were retained.

| Automation | ID | Retained model / trigger |
| --- | --- | --- |
| grok-0900 | e3f13514-a5e1-11f1-a7d1-d6b4613131ce | Gemini 3.8 Flash High / 09:00 JST |
| grok-1200 | f56b1e90-a695-11f1-a7d1-d6b4613131ce | Grok 4.7 High / 12:00 JST |
| grok-1500 | 24b7ef85-a696-11f1-a7d1-d6b4613131ce | Grok 4.7 High / 15:00 JST |
| grok-1800 | 35f1c387-a696-11f1-a7d1-d6b4613131ce | Grok 4.7 High / 18:00 JST |
| grok-2000 | 48f362d9-a696-11f1-a7d1-d6b4613131ce | Grok 4.7 High / 20:00 JST |
| grok-2100 | 70416d0e-a696-11f1-a7d1-d6b4613131ce | Grok 4.7 High / 21:00 JST |
| grok-2200 | 7dc1527d-a696-11f1-a7d1-d6b4613131ce | Grok 4.7 High / 22:00 JST |
| grok-2300 | 90f060a3-a696-11f1-a7d1-d6b4613131ce | Grok 4.7 High / 23:00 JST |
| VspoDex batch go-live reviewer | cc54645d-b053-11f1-bf4b-42ffb4d10ea7 | Grok 4.6 High / webhook only |

Scheduled reviewers retain sushinaito/vspodex; the batch reviewer retains
tsukimi-cursor-batch-reviewer, main. The inactive lab and legacy hook bootstrap
were not used for this installation. No test run or webhook was dispatched.

- Unchanged runtime pin:
  `d4e84053c8351577683329a4ad0fa886b31bf00e4567ef9aafc442f8ab7758e8`.
- SWEEP: 5,255 bytes, SHA-256
  `dd48b052bbf5d92c77909daa699208abaaf523c6cd6f0d92475dc43092023fd1`.
- BATCH-LIVE: 5,263 bytes, SHA-256
  `c4dabcc6438880188564d1767199d25e292833580eb27bf12c26d7508a23b1e0`.
- Policy: 2,273 bytes; insertion including spacing adds 2,275 bytes/run,
  or 72,800 bytes per 32-invocation accounting cohort. Actual execution-day
  usage must include carry-in invocations; the cohort is not a calendar-day cap.

The original incident is Cursor run
`bc-5579e967-4bb7-484d-b5b3-3477b4f1a769`. Its later owner-requested continuation
reports the dashu approval and both links applied, with before/after receipts.
This installation did not repeat those production writes. That continuation
predates this policy and is not behavioral acceptance of it. The next ordinary
scheduled run remains the autonomous-behavior check.
