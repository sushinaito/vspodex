# Twitch lifecycle rollout and quota assessment

Class: bounded recurring impact. User approved the 20-minute/capped worker
approach on September 10. No new scheduler, instance, migration, model call,
YouTube live polling, or per-viewer database work.

The adapter reuses its three existing Helix reads (users, streams, latest five
archives). Exact `stream_id` matching and login propagation add zero requests.
The new population is stale, unexpired Twitch live temp pages. With N eligible
talents, the nominal ceiling is 3 snapshots/hour/talent × 3 Helix reads = 9N
reads/hour; a first-time missing channel ID adds one resolution call. Four
talents continuously eligible for eight hours produce at most 96 snapshots,
288 Helix reads, plus at most four initial resolutions. API authentication and
an existing bounded 401 retry can add requests. Current provider headroom was
not remeasured; this is a bound, not a claim about current traffic or savings.

The existing 25-attempt cap and three-minute cadence cap the entire sweep at
500 attempts/hour across old and new populations, with a shared 20-minute
per-person cooldown even on failures/quota skips. Cooldowns are process-local;
a daemon restart permits a new attempt, as before. Eligibility stops when the
page expires (live expiry uses start + 36 hours), or it ends without a live host.

Supabase retains one candidate SELECT per tick, now capped at 250 records of
two UUIDs (roughly 30 KB JSON maximum, excluding protocol overhead). Per snapshot
there are the existing small identity/freshness/orphan reads, metadata update,
page upsert, and conditional orphan updates. No title/description text is added
to the candidate projection. Render retains the existing process/service hours;
additional runtime and response bytes scale with the bounded snapshots above.

One-time delivery: one code PR CI job (10-minute workflow ceiling) and staging
preview under existing deploy policy. Main release remains batched; Render
requires explicit deployment. TEMP-UNCACHE remains intact. No production data
backfill is part of this change.

Verification: offline adapter tests count the three Helix reads; local SQL
fixtures test missing/live/ended-host eligibility, unchanged YouTube scope and
250 unique candidates; cooldown/cap tests retain their existing limits. After
release, compare `external-refresh:` attempted/refreshed logs and Render/Twitch
usage at existing cadence. Verify a live page without VOD, VOD replacement with
one active tile, no-VOD end, and failed-request retry after cooldown.

Apply the additive TWITCH.md section to installed sweep/webhook/Grok Bot prompts
after confirming the worker commit is live. Repository files do not install
prompts or change the current schedule. Do not start extra evaluation sweeps.
