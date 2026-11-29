# Load testing VspoDex

Start a local development server with a seeded database. In a second terminal, run a small test of the local API.

```sh
pnpm loadtest --target http://localhost:3000 --only api-live --profile smoke --max-requests 50 --max-mb 2
```

The generator uses a fixed number of concurrent users. Each user waits for its current response before sending another request. The request limit includes in-flight requests. The byte limit applies to response body bytes read by the application across all requests. Reaching it cancels active requests. Network headers, buffering, compression and provider billing are measured separately.

| Option | Behavior |
| --- | --- |
| `--target` | Base URL, default `http://localhost:3000`. |
| `--only` | Comma-separated names from [the route list](routes.mjs). Video IDs in the sample mix require matching fixture data. Redirects are recorded as responses. |
| `--profile` | `smoke` uses one user for 20 seconds. `ramp` increases from two to 80, `spike` briefly uses 60 and `soak` uses eight for ten minutes. |
| `--vus`, `--sec` | Override the profile with fixed concurrency and duration. |
| `--max-requests`, `--max-mb` | Maximum requests and MiB read. Defaults are 5,000 requests and 200 MiB. |
| `--timeout` | Per-request deadline in milliseconds, default 45,000. |
| `--out` | Save the result as JSON. |

Read the status and error counts alongside the per-route latency percentiles. A fast redirect or a missing fixture measures a different path from a successful page render. Cache status is recorded when the server supplies a cache header. Results from a local development server describe that server and its dataset.
