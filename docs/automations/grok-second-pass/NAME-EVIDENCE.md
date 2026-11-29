# Participant names must match their evidence

The owner asked on October 2, 2026 for the reviewers to be hardened against the wrong chips found in that day's census (`output/chip-accuracy-2026-10-02/`, kept local).

Over 48 hours there were 82 displayed chips. 2 were wrong, and both had `source='manual:grok-review'`. In both, a name was respelled toward a similar person already in the database:

- `9LYpEdSutcQ` (胡桃のあ, CR Cup).
  - The title 「めーぷるなっつたっぴー」 names 樋口楓, 胡桃 ("nuts", the host herself) and 1tappy.
  - The reviewer wrote なっち and linked Nacchi081, who plays on 花芽すみれ's team.
- `ltFql2OOfoE` (紡木こかげ, CR Cup scrim).
  - The published coach of the team is ちゃんりよ (RIG, Twitch `chanriyo__`).
  - The reviewer wrote ちゃんりお and linked the unrelated account CR_rion.

The LLM classifier lane had no errors in that window. Extending the census to Sep 23–29 checked 204 more displayed rows, 42 of them from the reviewer, and found 204 correct. Over Sep 23 – Oct 2 the reviewer lane was wrong in 2 of about 66 rows, and both errors follow this one pattern. Both rows were rejected on October 2.

A database guard was evaluated and rejected. The rule tested was: insert only when `raw_name` appears in the title or description, or is a known name of the linked identity. It would have flagged 23 of 314 reviewer chips from the previous 30 days, and almost all of those were correct: handle spellings such as `jirajisaki`, and nicknames such as うひまん → 千燈ゆうひ and あかりん → 夢野あかり. Recognising the error needs judgment, so the rule is a prompt policy.

## Policy

`participantNames` in `scripts/automation-review-runtime.mjs` is placed in the saved bootstrap, right after the 2026-09-25 autonomy policy and before the bundle preflight. The D1 bootstrap carries the same text.

- Write a new row's `raw_name` exactly as the cited evidence spells it, and never respell it toward a known identity. Existing rows keep their `raw_name`, as the bundles already require.
- Link only an identity that matches that evidence, or that a source explicitly ties to it.
- A one-character difference means a different person until proven otherwise.
- On team or tournament streams, check the published team and coach list. Another team's roster alone does not prove participation here. The roster guards against borrowing another team's players; it does not exclude a participant verified directly, such as a co-host or watchalong guest who plays on a different team.
- If no matching identity exists, use the identity path or leave the participant unlinked with the blocker; never link a lookalike.

The immutable bundles, pins, prompts, helpers, schedules, models, permissions and the installed runtime are all unchanged.

## Quota impact assessed before editing

- **Classification:** bounded recurring prompt input. There are no new schedules, permissions, endpoints, or research and write allowances. Actual consumption can change within the existing guards: a team-list check may spend a research call a run would otherwise have skipped, and resolving the real participant through the identity path can create an identity and insert its link instead of a wrong one.
- **Meter:** Cursor model input only.
  - 690 more bytes per invocation (policy plus separator).
  - A 32-invocation accounting cohort (8 scheduled sweeps plus up to 24 batch dispatches per UTC dispatch date) adds about 21.6 KiB before tokenization and cache.
  - As AUTONOMY.md records, that cohort is not an execution-day ceiling. Unexpired batch leases carry dispatches into a later execution day, so report actual executions, including carry-in.
- **Budget:**
  - Saved bootstraps grow from 5,349/5,357 to 6,038/6,046 bytes (SWEEP/BATCH-LIVE, pin `768347ae…`), under the 6,144-byte limit that the tests enforce.
  - D1 bootstraps grow from 4,967/4,975 to 5,657/5,665 bytes.
- **Supabase, YouTube, Gemini, GitHub Actions, Render, Cloudflare:** no new allowance or cadence. Reviewer reads and writes stay inside the existing per-run research, identity and write limits.

## Installation

1. Generate both bootstraps with the currently installed pin from `.cursor/environment.json`:
   ```sh
   node scripts/automation-review-runtime.mjs --bootstrap <pin> SWEEP
   node scripts/automation-review-runtime.mjs --bootstrap <pin> BATCH-LIVE
   ```
2. Before saving, reload each dashboard's current Agent Instructions and hash them. Expected text is either the bootstrap generated from the base commit, or the last recorded installation: the 2026-09-25 receipt in AUTONOMY.md, SWEEP SHA-256 `dd48b052…` and BATCH-LIVE `c4dabcc6…`.
   - The only difference between those two is the Sep 28 preflight file-layout check, which still accepts the installed v1 layout.
   - Text that matches neither is unknown drift. **Stop and reconcile it; never overwrite it.**
3. Save SWEEP in the eight scheduled reviewers and BATCH-LIVE in the production batch reviewer (IDs in AUTONOMY.md). Change only Agent Instructions; preserve enabled state, schedule, model, repository and connections.
4. Reload each saved prompt and compare it exactly with the generated text. Do not launch a test run or dispatch a webhook.

Behavioural acceptance is the next ordinary run that seeds a team-stream participant. Saved-text verification is not behavioural evidence.
