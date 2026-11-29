# Dependency patches

## masterchat@1.1.0

YouTube gift-purchase announcements can omit `header.authorBadges`. Masterchat
reads its `.length` unconditionally, throwing from `fetch()` and discarding the
whole response, including unrelated chat messages. An empty array also crashes
when `parseMembership` dereferences the missing last badge.

The patch checks that the last badge exists before parsing membership. Both the
ESM and CommonJS entry points are patched; announcements and ticker contents
share this parser. Other errors still propagate to the existing bounded ingest
retry loop.

`apps/worker/src/lib/chat/masterchat-parser.test.ts` exercises the installed
package with missing, empty, non-member, and member badges. Keep the patch until
an upstream release passes those fixtures without it. Installs must run from
the workspace root with the committed pnpm lockfile so the patch is applied.

## next@16.4.6

This patch was first written for 16.3.3. Both `html-bots.js` files are
byte-identical in 16.4.6, so the upgrade carried it over unchanged.

Next classifies every uncached page render's User-Agent against
`HTML_LIMITED_BOT_UA_RE` up to five times (`getBotType`, `isBot` and
`shouldServeStreamingMetadata` in base-server and the app-page template). Its
first alternative, `[\w-]+-Google`, is unanchored and backtracks quadratically
on long word/hyphen runs. On the built Worker (local workerd) a 32K-character
User-Agent took 5.4 s per request against 33 ms for Chrome's. Production's
per-request limit is 3,000 CPU-ms, and Cloudflare admits ~128 KB of headers,
so one crafted request could burn the whole limit.

The patch rewrites the start of the pattern as
`(?:^[\w-]+|[\w-])-Google|Google-[\w-]|…`. Every consumer only asks whether it
matches, in one of two contexts, and the answer is unchanged in both:

- **Unanchored** (all five request-time calls, via `test()`): any match of
  `[\w-]+-Google` ends with one `[\w-]` character followed by `-Google`, which
  the `[\w-]` branch finds. The `^` branch finds nothing more.
- **In the PPR bypass rule**, without `i`: with `cacheComponents`/PPR,
  `next build` puts the pattern in the prerender manifest's
  `experimentalBypassFor` `user-agent` rule, and `matchHas` compiles its value
  as `^${value}$`.
  - Since Next 16.4 (#96584) the value is `.*(?:${source}).*`, so a bot token
    anywhere in the User-Agent counts. The patched pattern gives the same answer
    there and stays linear.
  - Before 16.4 the bare source was anchored, so the first alternative had to
    match from position 0. Shortening the run everywhere would have dropped
    `Mediapartners-Google` and `AdsBot-Google (+http://…)`; the `^`-pinned
    branch keeps them. The test still covers that form.

  This app enables neither option today, and its manifest has no such rule.

The remaining run is pinned by `^`, so each test tries it once, from position
0. That is linear, and every other position costs constant work.
`Google-[\w-]+` was never quadratic, because nothing follows the run; it is
shortened to match #1295's copy, which is the same answer in both contexts.

Both module formats are patched: the CommonJS file is what base-server and
`next.config`'s default `htmlLimitedBots` string (serialized into
required-server-files.json at build) read, and Turbopack compiles the app-page
template's copy from the ESM file. The precompiled `app-page*.runtime.prod.js`
bundles keep an upstream copy. It is only used as a client prefetch guard on
`window.navigator.userAgent`, and patching it would mean shipping 50 KB
minified lines. `pnpm cf:build` ends with
`apps/web/cloudflare/html-bots-bundle-check.mjs`. It fails the build if any
other server-side file in `.open-next` still carries an upstream run, or if no
patched copy is present at all. It uses the existing TypeScript build dependency to parse literal tokens
and resolve lexical bindings across the entire file; comments cannot exempt
subsequent code, and same-name symbols in other scopes remain independent.
Unparseable output containing an upstream pattern fails closed.

`apps/web/cloudflare/next-html-bots.test.mjs` pins the installed version. It
diffs classification against the verbatim upstream pattern through every Next
entry point, including the real `matchHas` for the anchored rule, on edge cases
plus a 4,000-case seeded corpus. It also bounds a 128 KiB User-Agent to under
100 ms. On a Next upgrade (pnpm also refuses an unapplied patch with
`ERR_PNPM_PATCH_NOT_APPLIED`), compare the new `html-bots.js` with the test's
`UPSTREAM_SOURCE`. Re-create the patch if a `[\w-]+-Google` run remains, or drop
the patch and the `cf:build` check once upstream is linear. Validate this patch
file with pnpm, not `git apply`: pnpm's output omits one "No newline at end of
file" marker, which `git apply` rejects.

## Next upgrades and `next/font/google`

Before 16.4, cold Turbopack builds could fail on `next/font/google`. Google
Fonts sometimes answers with extensionless `/l/font?kit=…&skey=…` URLs
(vercel/next.js#99114). Turbopack split its internal font query at the `&`,
and `next build` failed with "next/font/google queries have exactly one entry".
A warm `.next/cache` hid the failure, because the stylesheet fetch was cached,
so only fresh worktrees failed. 16.4.3 fixed it (#100158).

`apps/web/cloudflare/next-font-google-check.test.mjs` runs as part of
`pnpm test`. It builds an offline fixture with both URL shapes, so a Next
version that brings the bug back fails the upgrade PR's tests.
