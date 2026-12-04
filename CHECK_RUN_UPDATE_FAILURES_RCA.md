# Check runs not updating after scans complete: root cause and fixes

| | |
| --- | --- |
| Service | `github-workflow-tool` (this repository), production `v2.1.9` |
| Investigated | 2026-10-16, using Datadog logs, APM traces and APM metrics for 2026-10-15 |
| Status | Fixes implemented on branch `update-checks-failure`; not yet merged or deployed |

## Summary

When a Veracode scan finished, the GitHub check run for it often stayed in "queued". The app's update to the check run wasn't failing at GitHub or on the network. It was waiting in a queue inside the app.
Every GitHub write the app makes goes through Octokit's throttling plugin, which sends at most one write per second from each queue. Probot normally gives each GitHub App installation its own queue. Because of a gap in `octokit-auth-probot`, the clients that webhook handlers use all share a single queue per pod, so every customer's writes on a pod line up behind each other. With 5 pods the fleet can send about 18,000 of these writes an hour, and weekday demand reaches that. At peak, a check run update waited 10 to 19 minutes before it was sent.

The current release made it worse. `updateChecks` waited 50 seconds, then sent the same update again without cancelling the first copy, up to 5 times. Each stuck update added up to 5 writes to the queue that was already full. After the fifth attempt the app logged "Check run update permanently failed" and gave up, while the queued copies went out minutes later.

Two fixes are implemented:

1. **One write queue per installation** (with capped rate-limit retries), so one customer's writes no longer wait behind every other customer's.
2. **Wait for a slow update instead of sending it again**, so a delay no longer turns into duplicate writes.

## Impact

- **Volume:** about 14,000 check run updates a day were reported as permanently failed: 14,099 on 14 October and 13,788 on 15 October.
- **Spread:** every customer org was affected, on all 5 pods, during weekday peak hours (about 11:00 to 22:00 UTC on 15 October).
- **What users saw:** check runs stayed "queued" long after the scan finished. That holds up pull requests that require the check.
- **Delayed, not always lost:** in every case checked, the update reached GitHub 10 to 19 minutes late. Some late writes were rejected with HTTP 403.
- **What we can't measure:** APM sampling, and the fact that info-level logs aren't indexed, mean we can't count how many updates were never applied.

## How a check run update is sent

1. The scan workflow in the customer's `veracode` repository completes. GitHub sends a `workflow_run` webhook through `github-workflow-webhook-auth` to `github-workflow-tool`.
2. Probot builds a GitHub client, `context.octokit`, for the webhook's installation. The handler downloads the scan artifacts and calls `updateChecks` (`src/services/check-services/checks.js`), which sends `PATCH /repos/{owner}/{repo}/check-runs/{id}`.
3. Probot 12.4.0's Octokit includes `@octokit/plugin-throttling` 3.7.0. Every write (POST, PATCH, PUT, DELETE) waits for a slot in a **write queue** that sends at most one write per second. Reads (GET) skip this queue.
4. Write queues are keyed by the client's `throttle.id`, which defaults to `"no-id"`. The queues are created once per process (`plugin-throttling/dist-node/index.js:142–157`), so every client with the same key shares one queue.

## Root cause

### Webhook clients share one write queue per pod

There are two ways Probot builds a client for an installation:

- **`probot.auth(installationId)`** sets `throttle.id` to the installation ID (`probot/lib/octokit/get-authenticated-octokit.js:25`). Each installation gets its own queue.
- **Webhook handlers** get `context.octokit` from `octokit-auth-probot`'s `event-octokit` path (`probot/lib/octokit/octokit-webhooks-transform.js:13`). In `octokit-auth-probot` 1.2.9 that path copies the app-level client's options and never sets `throttle.id` (`octokit-auth-probot/dist-node/index.js:149–150`).

As a result, every webhook client on a pod uses the `"no-id"` queue. All customers' webhook writes on a pod are sent one at a time, one per second:

```text
webhook for org A ─┐
webhook for org B ─┼─► context.octokit ─► one write queue per pod ("no-id", 1 write/s) ─► api.github.com
webhook for org C ─┘          │
                              └─ reads skip the queue ───────────────────────────────────► api.github.com
```

### The fleet runs at that limit every weekday

With 5 pods the queues can send about 5 × 3,600 = 18,000 writes an hour. Writes include workflow dispatches, check run creation, check run updates, comments and issues. Weekday demand reaches about 20,000 an hour, so the queues fall behind and stay behind until demand drops in the evening.

### The retry logic added duplicate writes to the full queue

In `v2.1.9`, `updateChecks` waited 50 seconds for each attempt. If nothing came back, it sent the update again, up to 5 times. The earlier request wasn't cancelled; it stayed in the queue.

So every update that waited more than 50 seconds put up to 5 writes into the queue that was already behind. That made the wait longer for everyone and caused more timeouts, and therefore more duplicates.

After the fifth timeout the app logged "Check run update permanently failed" and dropped the update. The queued copies were still sent later.

### Why it looked like a GitHub or network problem

- **Reads looked fine:** between attempts the app reads the check run back (a GET). GETs skip the write queue, so they returned at once and showed `status: queued`. The update simply hadn't been sent yet.
- **The timeout looked like a network timeout:** the 50-second error is created by the app (`code: ETIMEDOUT`, `status: 408`). It looks like a network failure but is a local wait.
- **Small orgs were hit too:** an org with very little traffic, such as `antestorg`, was affected because its writes waited behind every other customer's on the same pod.

## Evidence

### 1. The original log extract: writes stall, reads don't

The extract (`antestorg`, 15 October) contains four check run updates that all failed the same way. Each attempt hit the 50-second limit, five times. After each timeout the read-back returned straight away with a real GitHub request ID, showing `status: queued`.

| Check run | Repository | Scan | First attempt | Gave up |
| --------- | ---------- | ---- | ------------- | ------- |
| 116584793247 | react-weather-app-deploy | IaC/secrets (cancelled run) | 18:01:24 | 18:05:52 |
| 116584904063 | react-weather-app-deploy | IaC/secrets | 18:03:57 | 18:08:26 |
| 116599054641 | react-weather-app | SCA | 18:34:33 | 18:39:00 |
| 116599044696 | react-weather-app | IaC/secrets | 18:34:46 | 18:39:14 |

**Not a network hang.** No `[updateCheck] Request failed` line appears. If a PATCH had stalled on the network, three things would follow:

1. node-fetch's 45-second request timeout would fire.
2. `@octokit/plugin-retry` would retry the request 3 times.
3. About 3 minutes later the app would log `Request failed … network timeout at: https://api.github.com/repos/antestorg/…`.

That line contains the repository name, so this repo-filtered extract would include it.

**Not payload size.** The cancelled scan (116584793247) had no results artifact, so its update was tiny, and it stalled the same way.

### 2. The writes were sent later, after the app had given up

APM traces show when each PATCH actually left the app:

| Check run | App gave up | PATCH actually sent | Result |
| --------- | ----------- | ------------------- | ------ |
| `IPG-MOM-Digital/gc-legal` 116579727407, pod `…9121f` ([trace](https://app.datadoghq.com/apm/trace/6ad112f30000000075f88578220e72bb)) | 17:57:21 (started 17:52:51) | 5 PATCHes, 18:09:02 to 18:11:50 | 200 each, 0.3–0.7s |
| `Payments-Optimization/zappdocs` 116571986200, pod `…17d68` ([trace](https://app.datadoghq.com/apm/trace/6ad113aa000000005e41b150fbbe3b00)) | 18:00:23 | 5 PATCHes, 18:10:31 to 18:15:21 | 403 each |
| `antestorg/react-weather-app` 116599044696, pod `…afb2f` ([trace](https://app.datadoghq.com/apm/trace/6ad11f980000000057cc82a06ea13ad5)) | 18:39:14 | 18:46:48 | 200 |

In the `gc-legal` trace, everything else ran immediately when the webhook arrived at 17:52:51:

- creating the installation token
- listing and downloading artifacts
- reading `veracode.yml`
- the five read-backs, about 170ms each

Only the five PATCHes were held, for 16 to 19 minutes. They went out 34 to 55 seconds apart, one per attempt. Every attempt's request was eventually sent.

### 3. Writes are capped at about one per second per pod

- **All write traffic goes to GitHub:** between 17:45 and 18:45 it was 12,926 POSTs and 5,362 PATCHes, all to `api.github.com`.
- **Output per pod is flat:** each pod sent 62 to 82 writes a minute (sampled on pod `i-0d66f6549b5a17d68`, 17:45–18:15), whatever the demand. The amount above 60 a minute comes from installation-token requests, which bypass the throttle, and from `probot.auth()` clients, which have their own queues.
- **The fleet hits the same ceiling every weekday:** hourly writes peak at about 20,000. On `v2.1.7` (September to early October) the peaks were 18,958, 20,734, 19,487, 19,877 and 20,030. On `v2.1.9` (12–15 October) they were 20,062, 20,152 and 20,351.
- **Capacity was fixed:** the deployment ran 5 replicas the whole time from 8 to 16 October, with no autoscaling.

### 4. Failures follow write volume

On 15 October, permanent failures appear once writes pass about 14,000 an hour and disappear when volume drops:

| Hour (UTC) | GitHub writes | Permanent failures |
| ---------- | ------------- | ------------------ |
| 00:00–10:59 | 4,967–12,474 per hour | 0–4 per hour |
| 11:00 | 14,698 | 165 |
| 12:00 | 17,694 | 1,166 |
| 13:00 | 20,351 | 2,181 |
| 14:00 | 18,332 | 985 |
| 15:00 | 18,830 | 1,662 |
| 16:00 | 17,919 | 1,293 |
| 17:00 | 18,025 | 911 |
| 18:00 | 18,704 | 1,330 |
| 19:00 | 18,427 | 1,252 |
| 20:00 | 19,070 | 1,441 |
| 21:00 | 16,865 | 1,084 |
| 22:00 | 11,972 | 300 |
| 23:00 | 7,636 | 1 |

Failures start below the 18,000 ceiling because traffic isn't spread evenly across pods and minutes. Bursts push individual pods over one write per second before the hourly average does.

### 5. The queue is shared by all customers on a pod

- **Spread:** between 17:30 and 19:00, first-attempt timeouts appear in more than 25 orgs, almost all on all 5 pods. Top five: `crcgrp` 163, `OMC-OPG-Omni` 128, `RevSpring` 102, `Payments-Optimization` 95, `simplisafe` 75.
- **Density on one pod:** pod `i-0d66f6549b5a17d68` logged timeouts for dozens of different orgs within a single minute (18:00–18:02).
- **A near-idle org still waited:** `antestorg` sent almost nothing itself. It had 10 sampled spans in 75 minutes, all reads, and its only indexed log lines are its own timeouts. Its update still waited 12 minutes, which it could only do behind other customers' writes.
- **The code matches:** the library code described under [Root cause](#webhook-clients-share-one-write-queue-per-pod) explains why.
- **Reproduced in a test:** a test in this branch drives two webhook clients through stock Probot and shows the second installation waiting behind the first.

### 6. The 5-attempt retry roughly doubled update traffic

Comparing two Tuesday–Wednesday pairs:

| | 6–7 Oct (`v2.1.7`) | 13–14 Oct (`v2.1.9`) | Change |
| - | ---------------- | -------------------- | ------ |
| PATCH (mostly check run updates) | 81,070 | 142,646 | +76% |
| POST (dispatches, check creation, tokens) | 455,392 | 467,946 | +3% |

POST volume follows scan demand and barely changed. The extra 61,000 PATCHes are most likely repeat attempts of updates already waiting in the queue, since the retry code is what changed between the two releases. They took about a tenth of a write budget that was already full.

### 7. What was ruled out

| Suspect | Finding |
| ------- | ------- |
| GitHub latency or the network | PATCHes that were sent completed in 0.2 to 0.7 seconds (p95 0.68s, 18:00–18:10). |
| GitHub secondary rate limits | No "secondary rate limit" or "Abuse limit" warnings between 17:30 and 19:30. |
| GitHub primary rate limits | Some installations did hit them (see [issue 4](#4-artifact-polling-uses-up-the-hourly-rate-limit)). But reads for the affected installations succeeded during the stalls, so they weren't rate limited. |
| `github-workflow-webhook-auth` | 932,298 info lines and no warnings or errors. Webhooks were arriving normally. |
| `github-proxy-service` | Only ordinary GitHub 404s and a restart at 18:47. It isn't in this path; the app calls `api.github.com` directly. |
| Size of the update | The smallest update (the cancelled scan) stalled the same way. |

### Limits of the evidence

- **When it started:** logs are kept for about 3 days (back to 13 October 19:08). The same write ceiling appears in APM metrics from mid-September, so updates were probably delayed at peak before `v2.1.9` too, but the logs can't confirm it.
- **Successes are invisible:** `github-workflow-tool` info logs aren't indexed in Datadog, so successful updates (`Check run updated successfully`) never show up there.
- **Sampling:** APM keeps only a sample of traces, so we can't count how many abandoned updates were applied later and how many were rejected.

## Fix 1: one write queue per installation, with capped rate-limit retries

### Why Fix 1 was needed

With one queue per pod, any burst of writes from one customer delays every other customer on that pod. Writes for the same customer should be paced, because GitHub's own limits apply per installation. Writes for different customers have no reason to wait for each other.

Separately, Probot's default rate-limit handlers (`probot/lib/octokit/probot-octokit.js:17–23`) return `true` every time. A request that GitHub keeps rate limiting is retried forever, and the caller never sees an error.

### How Fix 1 was implemented

**New module** [`src/services/probot-octokit.js`](src/services/probot-octokit.js) builds a Probot Octokit class whose options are adjusted for every client Probot creates, including webhook clients:

```js
function withInstallationThrottle(instanceOptions = {}) {
    const installationId = instanceOptions.auth?.installationId;

    const throttle = {
        ...instanceOptions.throttle,
        // Probot 12 sets the deprecated onAbuseLimit handler, which the
        // throttling plugin uses in preference to onSecondaryRateLimit.
        onAbuseLimit: undefined,
        onSecondaryRateLimit: rateLimitHandler('Secondary rate limit', MAX_SECONDARY_RATE_LIMIT_RETRIES),
        onRateLimit: rateLimitHandler('Rate limit', MAX_PRIMARY_RATE_LIMIT_RETRIES),
    };

    if (installationId && throttle.id === undefined) {
        throttle.id = installationId;
    }

    return { ...instanceOptions, throttle };
}
```

- **Queue per installation:** each client's queue is keyed by its installation ID. Webhook clients get the same key Probot already uses for `probot.auth(installationId)` clients, so all writes for one installation on a pod share one queue. Clients that already have a key keep it. The app-level client, which has no installation, is unchanged.
- **Capped retries:**
  - **Secondary rate limits:** retried at most 3 times.
  - **Primary rate limits:** retried once. The plugin still waits until GitHub's reset time (up to an hour) before that retry.
  - **Logging:** each hit is logged as a warning, for example: `[octokit] Secondary rate limit hit with "PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}" for acme/app - retryAfter: 60s, retryCount: 3, willRetry: false`.
- **Deprecated handler cleared:** `onAbuseLimit` is set to `undefined`. Probot 12 sets that deprecated handler, and plugin-throttling 3.7.0 uses it in preference to `onSecondaryRateLimit`. Without clearing it, the new handler would be ignored.
- **`createProbot(options)`** returns `new Probot({ ...options, Octokit })`. The Octokit class is built on first use, so tests that mock `probot` don't break when the module loads.

**Call sites:** every place that built Probot now calls `createProbot`:

- [`src/services/probotManager.js`](src/services/probotManager.js): the instance the webhook route uses.
- [`src/services/service.js`](src/services/service.js) `getProbotInstance()`: used by manual scans and by listing an organisation's repositories.
- [`src/services/fix-completion-service.js`](src/services/fix-completion-service.js): Fix for SCA completion.

**Effect:** an installation's writes now wait only behind that installation's own writes. That's at most one per second per pod, or about five per second across the fleet. A quiet org isn't held up by a busy one.

**Trade-off:** busy orgs can now write faster than before, and may start meeting GitHub's secondary limits. Those are now capped and logged; see [After deployment](#after-deployment).

### Tests for Fix 1

[`test/services/probot-octokit.test.js`](test/services/probot-octokit.test.js), 11 tests.

Unit tests for the options and handlers:

- keys the write queue by installation for webhook clients
- keeps the queue key Probot sets for `probot.auth` clients
- leaves app-level clients without an installation key
- replaces Probot's rate-limit handlers, clears `onAbuseLimit`, and keeps other throttle options (such as `enabled` and a Redis `connection`)
- retries secondary rate limits up to 3 times and primary rate limits once, then stops
- logs the request, repository and retry decision
- `createProbot` builds Probot clients from the installation-keyed Octokit

End-to-end tests drive real Probot webhook handling with a fake GitHub `fetch`. They issue installation tokens with a generated RSA key and make no network calls:

- **The fix works:** three updates are queued for one installation, and the second installation's update still goes out in under 500ms.
- **The original bug:** stock `ProbotOctokit` makes the second installation's update wait at least 2.5 seconds. That's the production problem reproduced. If a future Probot upgrade fixes this upstream, this test will start failing, which signals that the workaround can be removed.
- **Retries are capped:** with every PATCH returning a 403 secondary rate limit, the request is sent exactly 4 times (1 plus 3 retries) and then fails. This shows the plugin uses the new handler, not Probot's.

## Fix 2: wait for a slow update instead of sending it again

### Why Fix 2 was needed

A slow update is almost always waiting to be sent, not lost. Sending it again can't make the first copy go out sooner. It only adds another write to the queue that is already behind, which is what drove the PATCH increase and the feedback loop described above.

### How Fix 2 was implemented

In [`src/services/check-services/checks.js`](src/services/check-services/checks.js), `updateChecks` now sends each attempt once and waits for that request to settle.

- **`waitForUpdate`** checks the request every 50 seconds (`PENDING_LOG_INTERVAL`). While it is still pending, it logs `update still pending after Nms - waiting for it rather than sending it again`.
- **Giving up:** after 15 minutes (`MAX_PENDING_WAIT`) it stops waiting and throws an `EREQUESTPENDING` error. `updateChecks` logs `Check run update still pending … Not sending it again; GitHub may still apply it.` and does not retry. The request isn't cancelled. If it finishes later, its outcome is logged (`update completed after Nms, after waiting had stopped`, or `update failed after …`). Before, that outcome was never recorded.
- **`settledWithin`** races the request against a timer and always clears the timer, so no stray timers are left behind.
- **Retrying real failures:** if the request comes back with a retryable error (HTTP 408, 429 or 5xx, or a connection error such as `ECONNRESET`), the existing logic is kept. The app reads the check run, stops if the update was applied anyway, and otherwise retries with backoff.
- **Fewer attempts:** `MAX_ATTEMPTS` drops from 5 to 3. `@octokit/plugin-retry` already retries 5xx and network errors 3 times inside each attempt, so 5 app-level attempts could mean up to 20 sends during a GitHub outage.

| Situation | Before (`v2.1.9`) | After |
| --------- | ----------------- | ----- |
| Update queued for 10 minutes | Resent 4 times, up to 5 writes queued, logged as permanently failed | One write, waited for, logged as successful |
| Update queued for more than 15 minutes | Same as above | One write; logged as still pending; late outcome logged |
| GitHub returns 5xx and the update wasn't applied | Up to 5 attempts | Up to 3 attempts |
| GitHub returns 5xx but the update was applied | Stops after the read-back | Unchanged |
| Permanent error (for example 422) | Fails immediately | Unchanged |

### Tests for Fix 2

[`test/checks.test.js`](test/checks.test.js), 6 new tests. They use Jest fake timers, so the 50-second and 15-minute waits run instantly:

- waits for a slow update instead of sending it again (one PATCH, no read-back, "still pending" logged)
- stops waiting after 15 minutes without sending it again, and logs the request's outcome when it later completes
- retries a server error once the check run shows the update was not applied
- doesn't retry when the check run shows the failed update was applied
- doesn't retry a permanent error
- gives up after three failed attempts

Run against the original `checks.js`, three of these fail: the two pending-request tests (the old code re-sends) and the attempt-cap test (the old code tries 5 times). The other three pass both before and after, confirming that behaviour is unchanged.

## Verification

- **Full suite:** 44 suites, 531 passed, 3 skipped. The baseline before the change was 43 suites and 514 passed; the 17 extra tests are the new ones.
- **Other test change:** [`test/services/fix-completion-service.test.js`](test/services/fix-completion-service.test.js) needed `ProbotOctokit` added to its `probot` mock. It now also asserts that the custom Octokit is passed to Probot.
- **Test run time:** the new Probot test file adds about 8 seconds, because the throttle's one-second gaps run in real time.

### After deployment

These Datadog log queries (`service:github-workflow-tool env:prod`) show whether the fixes are working:

| What | Query | Expected |
| ---- | ----- | -------- |
| Permanent failures | `"Check run update permanently failed"` | Drops from about 1,000–2,000 an hour at peak to near zero |
| Updates still pending after 15 minutes | `"Check run update still pending"` | Rare. A steady stream means one installation is producing a lot of writes. |
| GitHub secondary rate limits | `"Secondary rate limit hit"` | Rare. Sustained hits mean an installation is near GitHub's limits. |
| PATCH volume | metric `trace.http.request.hits{service:github-workflow-tool,resource_name:patch}` | Back to the pre-`v2.1.8` share of total writes |

## Other issues and recommendations

The fixes above remove the cross-customer queue and the duplicate writes. The issues below were found during the investigation and are not fixed on this branch.

| # | Issue | Effect | Recommendation | Priority |
| - | ----- | ------ | -------------- | -------- |
| 1 | No capacity headroom | Fixed 5 replicas; total write capacity is fixed | Scale out now as a stopgap; autoscale on write load | High until Fix 1 ships |
| 2 | Installation tokens created far more often than needed | Largest single write endpoint; extra latency and load | Reuse Probot instances in `getProbotInstance()`; consider a shared token cache | High |
| 3 | Failed check updates are never recovered | A check whose update finally fails stays "queued" forever | Durable retry, or a reconciliation job driven by `scan_audit` | High |
| 4 | Artifact polling uses up the hourly rate limit | Requests for some installations wait up to an hour | Poll less often, with backoff | Medium |
| 5 | Annotation batches: one PATCH per 50 annotations, no retry | Large results create many writes; failures are silent | Cap annotations; use `updateChecks` | Medium |
| 6 | Little visibility in Datadog | Successes invisible; no queue or latency metrics | Add metrics and monitors | Medium |
| 7 | 403 `Invalid app_id` on check run updates | Writes rejected for check runs created by another GitHub App | Find which app created them; skip updates for check runs the app didn't create | Low |
| 8 | Old Probot / Octokit stack | Deprecated handlers; this bug lives in old library code | Plan a Probot upgrade | Low |

### 1. No capacity headroom

The deployment runs a fixed 5 replicas, and until Fix 1 is deployed each pod can send only one write per second for all customers.

**Recommendation:** until the fixes are live, scale `github-workflow-tool` to about 10 replicas, which doubles write capacity at once. Longer term, autoscale on a signal that reflects GitHub work, such as outbound write rate or the queue-wait metric in issue 6, rather than CPU. After Fix 1 the limit is per installation per pod, so extra pods also raise the ceiling for the busiest orgs.

### 2. Installation tokens are created far more often than needed

`POST /app/installations/{id}/access_tokens` was the most frequent single write endpoint in the sampled traces: 1,055 sampled spans between 14:00 and 18:00 on 15 October. The next most frequent had 161. Installation tokens last an hour, and Probot caches them per Probot instance.

- **The cause:** `getProbotInstance()` (`src/services/service.js:1323`) builds a new Probot, with a new, empty token cache, on every call. So every call to `getInstallationOctokitByAppInstallationId()` without an existing instance creates a new token (`service.js:1718`, `:1737`). On top of that, each pod keeps its own cache, so each installation can get up to 5 tokens an hour even on the webhook path.
- **Recommendation:** have `getProbotInstance()` reuse a cached instance per host.
- **Caution:** don't reuse `probotManager.getOrCreateInstance()` as it stands. The webhook route (`src/index.js:135–147`) loads its event handlers only into instances it creates itself. If another caller creates and caches the instance first, the webhook route would reuse it without loading any handlers (see the comment at `src/services/fix-completion-service.js:55`). Either keep a separate cache for API-only instances, or make `probotManager` record whether handlers have been loaded and load them on first webhook use.
- **Later:** a token cache shared across pods would cut token creation further. That would be custom work: Probot's Redis option only coordinates throttling, not tokens.

### 3. Failed check updates are never recovered

When an update finally fails, `updateChecksForCompletedSastScan` logs the error and returns, and nothing tries again. Fix 2 makes this rarer, because pending updates are no longer abandoned and duplicated. But a rejection (for example a 403 or a persistent 5xx), or a pod restart while an update is queued, still leaves the check "queued" permanently.

**Recommendation:** when an update can't be completed, record the intended final state (repository, check run ID, status, conclusion, title, summary) and retry later. The app already uses SQS, so a delayed SQS message is a natural fit. As a backstop, add a scheduled job that finds `scan_audit` rows with a completed workflow (`workflow_completed_time`, `workflow_conclusion`, `check_run_id`) whose check run is still `queued` on GitHub, and completes them.

### 4. Artifact polling uses up the hourly rate limit

When a workflow completes, `completedRun` (`src/handlers/workflow-run.js:34–40`) lists the run's artifacts and, if none are found yet, polls up to 20 more times at one-second intervals. These are reads, so they don't use the write queue, but they count against the installation's hourly GitHub limit. Between 17:30 and 19:30 there were hundreds of `Rate limit hit with "GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts", retrying in N seconds` warnings, with waits of up to 3,588 seconds. Everything else for that installation, check updates included, then waits for the hourly reset.

**Recommendation:** poll with exponential backoff (for example 2, 4, 8, 16 seconds) and fewer attempts. Skip polling when the webhook payload already shows the run won't have produced artifacts, for example a cancelled run. Once issue 3 is in place, treat "no artifacts yet" as something to retry later rather than polling inside the webhook handler.

### 5. Annotation batches: one PATCH per 50 annotations, with no retry

For pipeline scans with findings, `updateChecksForCompletedSastScan` (`src/services/check-services/update-checks-with-artifact.js:136–153`) sends one PATCH for every 50 annotations, which is GitHub's per-request limit. It calls `updateCheck` directly, so there is no retry or verification, and any failure lands in the same catch that only logs.

A repository with thousands of findings creates dozens of writes for one check run. One repository had 161 sampled check-run PATCHes in 4 hours.

**Recommendation:**

- Cap the number of annotations sent (for example the 50 to 100 highest-severity findings) and link to the full results in the summary.
- Send the batches through `updateChecks` so they get the same retry and verification handling.
- Make failures in this path visible, at least as `error` logs that include the check run ID.

### 6. Little visibility in Datadog

- **Successes aren't recorded:** info-level logs from `github-workflow-tool` aren't indexed in production, so successful updates can't be counted.
- **Short history:** logs are kept for about 3 days.
- **Sampling:** APM traces are sampled.
- **No metrics:** there was no metric for how long a write waits before it's sent, which is what would have shown this problem directly.

**Recommendation:**

- Emit metrics through DogStatsD (the Datadog agent is already present): check update outcomes (success, verified after failure, pending, failed) by scan type, end-to-end update latency, and write queue wait. The wait is the time between calling `octokit.checks.update` and the outbound request starting, and can be measured with a wrapped `request.fetch`.
- Add monitors on the rate of "permanently failed" and "still pending" logs, and on "Secondary rate limit hit".
- Consider indexing a sampled fraction of info logs for this service.

### 7. 403 `Invalid app_id` on check run updates

Some updates are rejected with `403 … Invalid app_id 4133355 - check run can only be modified by the GitHub App that created it`. Those check runs were created by a different GitHub App registration than the one updating them, possibly another Veracode app or an older registration installed on the same org. Every attempt is wasted.

**Recommendation:** find which app created these check runs (the check run's `app` field in the GitHub API) and why the updating installation differs. The error is already treated as non-retryable, so each affected update costs one wasted write. Log it at `warn` with the org and check run ID, so the affected orgs can be listed and followed up.

### 8. Old Probot / Octokit stack

The app runs Probot 12.4.0, which bundles `@octokit/core` 3.6, `@octokit/request` 5.6.3 (node-fetch), `plugin-throttling` 3.7.0 with the deprecated `onAbuseLimit` handler, and `octokit-auth-probot` 1.2.9, where the missing queue key lives.

**Recommendation:** plan an upgrade to a current Probot release. Treat it as its own piece of work, because the Octokit APIs and request layer changed between major versions. Re-run `test/services/probot-octokit.test.js` against the new version. If the stock-`ProbotOctokit` test starts failing, the upstream library now keys webhook queues by installation, and `withInstallationThrottle` can be simplified to just the rate-limit handlers.

## Appendix: Datadog references

| Item | Reference |
| ---- | --------- |
| Delayed `gc-legal` update (17:52 → 18:09–18:11) | [trace 6ad112f30000000075f88578220e72bb](https://app.datadoghq.com/apm/trace/6ad112f30000000075f88578220e72bb) |
| Delayed `zappdocs` update, rejected with 403 | [trace 6ad113aa000000005e41b150fbbe3b00](https://app.datadoghq.com/apm/trace/6ad113aa000000005e41b150fbbe3b00) |
| `antestorg` update sent at 18:46:48 | [trace 6ad11f980000000057cc82a06ea13ad5](https://app.datadoghq.com/apm/trace/6ad11f980000000057cc82a06ea13ad5) |
| Permanent failures by hour | logs: `service:github-workflow-tool env:prod "permanently failed"` |
| Rate-limit warnings | logs: `service:github-workflow-tool ("Rate limit hit" OR "secondary rate limit" OR "Abuse limit")` |
| GitHub writes per hour | metric: `sum:trace.http.request.hits{service:github-workflow-tool AND env:prod AND peer.hostname:api.github.com AND (resource_name:post OR resource_name:patch)}.as_count().rollup(sum, 3600)` |
| Replica count | metric: `max:kubernetes_state.deployment.replicas_available{kube_deployment:github-workflow-tool}` |
| Outbound write spans | APM: `service:github-workflow-tool operation_name:http.request @http.host:api.github.com @http.method:(POST OR PATCH)` |
