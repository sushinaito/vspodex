# How I build with coding agents

VspoDex is a solo project. Most code changes were written by coding agents
(Claude Code, Cursor and Codex) working from my instructions. Of the 4,016 commits
on the private repository's main branch, 1,715 carry an AI co-author trailer. I
treat the agents like contributors on a team: they get standing rules, their work
goes through review gates, and I decide what ships.

## Standing rules every agent reads

The private repository has agent instruction files (`CLAUDE.md`, `AGENTS.md`) that
every agent loads before working. The main rules:

- **Quota-impact gate.** Before any code, configuration or infrastructure change,
  the agent classifies it as having no, one-time or recurring hosted cost. For
  recurring cost it names the meter (YouTube units, D1 rows read, Worker CPU,
  database egress…), estimates the change at its natural scale (per request, per
  poll tick, per day), and designs a bound: a cap, cache, batch size or backoff.
  If the impact can't be bounded, it stops and asks me. Every handoff ends with a
  `Quota impact` block.
- **Staging first.** Pull requests go to `staging`, never straight to `main`.
  Releases to production are batched.
- **Verify before claiming.** A change counts as done only after typecheck, tests
  and a check in the running app. Failed or skipped checks are reported as
  failed or skipped.
- **Shared operational memory.** Facts learned in one session, such as an incident
  cause, a quota limit or a runtime trap, are written down as short notes that
  every agent and machine reads. The publishing script refuses anything shaped
  like a credential.

## Risk-routed AI code review

[`scripts/pr-review/`](../scripts/pr-review/) reviews each pull request alongside
CI and the release gates. It routes the PR into one of three lanes:

1. **A deterministic classifier runs first.** It accepts only small, bounded
   changes to UI components, hooks and pure utilities from a trusted author.
   Anything that touches data access, auth, caching, routing, timers, the player,
   quota or infrastructure goes to the *pro* lane, which needs a stronger review.
   Changes that are only inert CSS are exempt.
2. **Routine changes get a model review.** Input and output follow a strict JSON
   schema, and the request is refused if it looks like it contains a credential.
   Findings need a concrete failure scenario and a fix.
3. **An independent second pass checks every finding.** It must reproduce or
   refute each one against the source by its candidate ID, and it can't add new
   findings. If the verifier stays uncertain, the PR escalates to the pro lane
   instead of passing.

Results go into a locked, append-only ledger keyed by the PR's base and head
commits. A missing or corrupt ledger fails closed.

## Where my attention goes

The agents write most of the lines. I spend my time on:
- deciding what to build and what it may cost;
- reviewing anything in the pro lane;
- owning production: incidents, rollbacks and the migration cutover;
- turning each incident into a rule or a test so it doesn't happen again.

Many comments in this codebase start with a dated incident ("on Oct 13 this
crashed…"). Each one records how a guard came to exist.
