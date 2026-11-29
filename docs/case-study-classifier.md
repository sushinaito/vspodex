# Case study: swapping the stream classifier's model

Every stream VspoDex tracks gets a type (game, collab, watch party, music, chat…),
a canonical game name and a list of collaborators. An LLM produces these from the
title, description and thumbnail. The code is in
[`apps/worker/src/lib/classify/`](../apps/worker/src/lib/classify/) and
[`llm-classify-stream.ts`](../apps/worker/src/lib/llm-classify-stream.ts).

## Why change models

The classifier ran on Gemini Flash-Lite. In November 2026 that API project's
prepaid balance ran out and every call returned HTTP 402. Before topping it up, I
checked whether Claude Haiku could take over as the primary model, keeping
Gemini as the fallback.

## Method

- **Sample:** 52 recent production streams.
- **Same inputs for both models:** the same system instruction, the same user
  prompt, the thumbnail first, and structured output against the same JSON schema
  at low reasoning effort, with no sampling parameters.
- **What I compared:** the stream type each model picked, how many reviewed
  collaborators it found, tokens, latency and cost per call.

The evaluation set came from production data and isn't included here. The 42/52 figure measures agreement between models. Independent human labels would be needed to estimate classification accuracy.

These invented titles illustrate the intended stream-type labels. They did not contribute to the reported results.

| Example title | Expected type | Reason |
| --- | --- | --- |
| “Watching the tournament final together” | `watchalong` | The host is watching someone else play. |
| “Playing ranked VALORANT solo” | `gameplay` | The host is playing the named game. |
| “Late-night chat and questions” | `chat` | The title describes a conversation. |

## Results

| | Claude Haiku | Gemini Flash-Lite |
| --- | --- | --- |
| Stream type agreement | 42 of 52 | (reference) |
| Reviewed collaborators found | 18 of 33 | 17 of 33 |
| Input tokens per call | ~34.7k | |
| Output tokens per call | ~250 | |
| Cost per call | ~$0.0036 | |
| Latency | 2–3 s | |

Most of the ten disagreements were Haiku following the prompt's own rules
more closely: watch parties carry no game, and vague solo streams count as
chat.

## The schema-order bug

The first run looked worse than that. Haiku labelled 10 of 12 official watch
parties `other`, while its own `reasoning` field said "watchalong".

The cause was property order. `reasoning` was the **last** field in the output
schema, so the model committed to a type before it reasoned. Moving `reasoning`
to the first property raised agreement on those watch parties from 2 of 12 to
10 of 12. A test in
[`llm-classify-stream.claude.test.ts`](../apps/worker/src/lib/llm-classify-stream.claude.test.ts)
keeps it first.

## Cost bound

The cost bound is a request count, not a dollar amount. A ledger in the database
admits at most 500 Claude requests per Pacific day, retries included
([`request-budget.ts`](../apps/worker/src/lib/classify/request-budget.ts)):
- at the measured average, 500 requests cost about $1.80;
- normal volume is 15–25 streams a day, which is a few dollars a month.

About 90% of the input tokens are the list of roughly 1,100 approved external
streamers the model matches collaborators against. Retrieving only the relevant
names would be the next cost cut.

## Failure handling

- **Account failures** (401, 402, 403, 404, a low-credit 400 or a spend-cap 429)
  pause that model for 30 minutes in-process. While one model is paused, streams
  go to the other one. While both are paused, the tick defers its batch without
  sending any requests.
- **Ordinary 429, 500 and 529 responses** are retried with backoff.
- **A failure tied to one stream**, such as a bad image or an answer that fails the
  schema, puts only that stream into a cooldown. The batch carries on.
- **A safety refusal** lets the fallback model try once.
