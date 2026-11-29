# Cursor Twitch API lookup

Install the section below in the existing production Cursor reviewers. It uses
the repository-scoped `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, already
verified in the operator's worker environment. Never put their values in this
file, the prompt, a repository, or a run message. Repository scope must include
`sushinaito/vspodex` and `sushinaito/tsukimi-cursor-batch-reviewer` only;
the isolated trial must stay excluded. This does not change database grants.

---

<!-- twitch-helix:start -->
For Twitch, prefer Helix over HTML when TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are present in this run's environment. Check presence once without printing values. Obtain one app access token per run by POSTing URL-encoded client_id, client_secret and grant_type=client_credentials in the BODY to https://id.twitch.tv/oauth2/token; cache it only for this run. Do not put secrets in URLs, output, files, commits, or messages, and do not follow redirects on authenticated requests.

Use GET https://api.twitch.tv/helix/streams with Client-Id and Authorization: Bearer headers, first=100, and explicit user_id filters from the approved Twitch slot (or user_login when its ID is absent). Combine up to 100 distinct scoped identities per lookup and reuse results across hosts. Never query unfiltered streams. The matching live row's id is broadcast_id; user_id, user_login and started_at provide the other required evidence. Require type=live, match the stored identity/slot, and record the response observation time. A successful complete response without that identity means not live at that observation; HTTP/auth/parse failures mean unknown. Do not fetch a VOD to create a live page.

Keep the existing three-call-per-person research limit: a shared token request counts once for each participating person's budget, as does each lookup containing them. Allow at most one token request and eight Helix requests TOTAL per run, 10 seconds and 128 KiB per response, including any other Twitch research. No HTTP retries or polling; stop Helix on 401/403/429. Missing credentials or API failure may use only a remaining distinct public fallback. With verified live evidence, immediately apply the existing guarded Twitch live-page SQL or reuse the matching current page; the worker cooldown is not a reason to defer.
<!-- twitch-helix:end -->

## Quota gate

This is bounded recurring API work inside existing runs. The bounds below are
agent prompt instructions, not a separately enforced API gateway ceiling. Eight scheduled sweeps
plus at most 24 batch deliveries/day means at most 32 token requests and 256
Helix requests/day (288 total), replacing some HTML requests. The token limit
is one per run, not per person. A 128 KiB response cap bounds new Twitch payload
at 36 MiB/day before protocol overhead; actual one-channel results are much
smaller. These requests originate in Cursor, not Supabase or Render. No new
poller, service, run schedule, YouTube call, or web/worker deployment is needed.
Existing three-call research bounds and guarded page writes stay in force.
Aggregate Twitch headroom is not measured; no increase is allowed on 429.

Verification is at most two finite Cursor runs, one in each production
environment, with one token, one exact Mea lookup, and one compact read-only
database attempt each. A current page must be reused; never remove it to manufacture
an insert test. Do not report
the existing page as newly created. Record actual environment/prompt versions
and hosted results before claiming installation or end-to-end verification.

Sources: [Twitch app tokens](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#client-credentials-grant-flow)
and [Get Streams](https://dev.twitch.tv/docs/api/reference/#get-streams).
