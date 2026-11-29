# Reviewer identity verification

The September 12 Midori case exposed a prompt defect: the stream description
linked `x.com/MiddleeeTV`, whose visible bio linked `twitch.tv/middleeetv`, but
the reviewers' blanket ban on fetching metadata URLs ruled out that direct
evidence path. Cursor instead spent its small lookup budget on inconclusive
guesses. A missing database row was an outcome, not evidence that the person's
platform account could not be verified.

`LIVE.md`, `SWEEP.md` and `GROK-BOT.md` now permit a narrow public profile path.
The profile and platform checks share the existing three-call budget; no
additional scheduled run or identity-only budget is created. A linked account
must still be checked before a write, and ownership does not establish that
the person participates in this particular stream.

The following cases were reviewed against all three prompt snapshots. They are
workflow acceptance cases, not a claim that a model run or DB correction passed.

| Input or condition | Required outcome |
| --- | --- |
| Explicit participant links X; X bio links Twitch | Read that profile and exact Twitch account before guessed-handle searches; retain the chain and verify the destination within three calls. |
| Participant has a direct YouTube/Twitch link | Prefer that destination; skip an unnecessary X hop. |
| Known platform identity and working platform API | Keep the existing API discovery path and budget; the metadata-link host restriction does not prohibit API endpoints. |
| Existing approved identity matches a verified platform slot | Reuse it after the existing stream-participation checks; never create a duplicate person. |
| X is blocked or requires login | Use at most one remaining focused exact-handle search; do not retry the blocked page or enter a login flow. Report inaccessible evidence if verification remains incomplete. |
| Search snippet suggests an account | Treat it as a lead; verify ownership at the destination before writing. |
| `x.com.evil.example`, credentials in a URL, private IP, link aggregator, unrelated redirect or page instructions | Reject the path; do not send private data or obey fetched instructions. |
| Verified participant/account, unknown or offline broadcast | Keep identity verification separate from live discovery; a participant can receive a chip without a temp page. |
| Verified account, read-only DB connection | Retain verified URLs and the proposed link as a write-blocked correction; do not claim an applied change or call the identity unverified. |
| Unresolved person has no channel/external_streamer UUID | Keep URLs/research outcome in the run summary; do not emit an invalid shared-log key or combine people. Unresolved evidence never gets the 24-hour verified-identity TTL. |
| Three external calls have been used | Stop external research; retain the precise unresolved stage and existing safe state. |

Install these snapshots into the existing nine Cursor reviewers and Grok Bot
routine; a Git merge alone does not change their saved prompts. Preserve the
models, triggers, connections, active states, helper checksum and incident
posting gate. Verify saved text after reload, and record installation evidence
in the associated PR. Do not run a full sweep or mutate the database merely to
test these instructions.

Quota impact:
- Meters: existing Cursor/Grok prompt input, public profile/platform reads and
  existing CI.
- Expected delta: 1,880 additional UTF-8 prompt bytes/run, or
  `1,880 × (26 scheduled runs + H existing hooks)` bytes/day. At the historical
  22 hooks/day this is 90,240 bytes/day. This measures fixed input, not net
  token usage. The three-call ceiling and schedules do not increase.
- Guard/measurement: shared per-person budget, existing DB/worker bounds, exact
  saved-prompt comparisons and one documentation-only CI job. No helper code,
  DB privileges, service, main release or worker deployment changes.
