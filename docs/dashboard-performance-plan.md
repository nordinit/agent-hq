# Dashboard load speed and timeout recovery

This plan records the original bottlenecks and proposed targets. See [Dashboard pages](dashboard-pages.md) for current behavior and [Metrics performance](metrics-performance.md) for local measurements.

## What users should experience

Opening a saved dashboard should show its layout, controls and available values immediately. One expensive calculation should affect only the cards that need it. A user should be able to leave the page open and see recovered results without reloading.

| Proposed release target | Measure from navigation or filter change |
| --- | --- |
| First useful value at p95 | Within 1 second with a reusable result, 2 seconds on a cold load |
| Initial loading ends | Within 5 seconds, even with a stalled request. Show data, a dated prior value, a confirmed background job or a specific error with a recovery action. |
| Typical saved dashboards | At least 99% of healthy loads show all requested values within 5 seconds, including valid empty results. Track stale results and errors separately. |

Measure the requested page. Placeholders, an unrelated overview, errors and queued jobs do not count as values. Test failures separately from healthy loads. The five-second UI deadline starts once the dashboard client is running and also covers metadata. If the page definition itself is unavailable, keep navigation usable and offer **Retry dashboard**.

## Why a timeout could dominate the original page

- [DashboardWorkspace](../ui/features/dashboard/DashboardWorkspace.tsx) starts with a default page. For operators it waits for the catalog, metric library, reports and dashboards before selecting the saved page. [useDashboardData](../ui/features/dashboard/useDashboardData.ts) then waits for all pinned definitions and sends groups of ten in sequence. Stats and recent completions also wait for one another.
- [queryMetricsBatch](../api/src/domains/metrics/queries.ts) processes cards serially in a shared transaction. Savepoints isolate known errors. The API returns the batch only after commit. The five-second SQL timeout applies per statement during evaluation. Planning, pool waits and cumulative work can extend the request substantially.
- [The read cache](../api/src/domains/metrics/readCache.ts) shares successful reads and drops failures. Nine cards needing the same read can spend about 45 seconds retrying a five-second timeout. Local PostgreSQL logs show bursts of repeated task snapshot and observation timeouts. Request tracing is needed to attribute individual statements to a page.

## Delivery order

### 1. Bound the wait and stop duplicate work

Instrument the browser, proxy and API with a shared load ID. Record times for metadata, first value, last value, pool wait, planning, snapshot and history reads, evaluation, proof writes and commit. Record counts of timeouts, duplicate reads, deferred cards and abandoned work. Keep task contents, filters and credentials out of logs.

Within each batch, remember a timed-out read by its exact method, SQL and parameters. Roll back the failed savepoint, skip repeat attempts for dependent bindings and let unrelated reads proceed. Preserve a distinct reason for timeouts, cancellation and hard limits. Today several failures share `query_limit_exceeded`.

Give interactive work a total deadline below the UI deadline. Start with 3 seconds at the API, cap SQL and lock waits by the remaining time, and stop scheduling work when time runs out. Leave room to commit successful results. Bound pool acquisition and check the budget between CPU-heavy stages. Propagate cancellation through the [UI proxy](../ui/app/api/v1/%5B...path%5D/route.ts) and API. The browser must independently end loading even if cancellation fails.

**Acceptance test** — Inject one timeout shared by nine bindings and one unrelated healthy binding. Assert one slow SQL attempt, a usable healthy result with working drilldown and a recovery state for every dependent card. Repeat with a hung metadata response and a disconnected browser.

### 2. Reduce work in the two slow reads

In [loadMetricData](../api/src/domains/metrics/data.ts), make the decision after expanding references, filters and groupings.

- **Current runs.** For eligible executing-agent metrics, use the run's agent ID as [the evaluator](../api/src/domains/metrics/evaluator.ts) already does. Skip observation reads when no expression or evidence depends on them. Keep history for event logic, historical attribution, instruction fingerprints and runtime fields derived from the creation event. Test corrections, missing agents and project moves.
- **Current tasks.** Replace per-task full snapshot construction on the metrics read path with a narrow projection. Resolve effective schemas and field generations once per distinct schema and select only required fields plus identity, authorization and drilldown data. Preserve status identities, decimal precision, custom field overrides and missing-value rules. Leave the canonical capture triggers intact.
- **Shared work.** Reuse compatible normalized inputs within the snapshot. Profile source verification and retention separately. If writes still dominate, batch them while keeping each metric's proof independently revocable. Check query plans before adding indexes.

**Acceptance test** — Compare fast and existing paths on the same fixture and time boundary. Match values, groups, denominators, attribution, quality, coverage, contributor identities and access decisions. Assert zero observation reads for eligible current runs. Keep the full path for unsupported cases.

### 3. Render independent results as they arrive

Load the preferred page and its pinned revisions first. Fetch picker metadata separately and defer the report library to editing. Avoid starting overview requests for a saved page. A slow optional catalog or older revision must leave other blocks usable.

Schedule visible blocks first. Group cards by shared reads and keep comparison columns together. Start with at most two independent groups in flight per page, subject to a server concurrency cap. Publish each committed group separately. Give stats, recent completions and task lists independent states. Cancel obsolete loads and ignore late responses after a scope change.

**Acceptance test** — Delay one group, one list and the editor metadata. Other values appear, filters work, and retry targets only the affected group. Comparisons never silently mix different windows or incompatible snapshots.

### 4. Show the last verified value and refresh in the background

Reuse retained query IDs and small summaries for the same authorized viewer, tenant, dashboard revision, metric pins, scope, filters, grouping, timezone and time selection. Check current permissions, source validity and proof expiry before serving. Clear values on access loss. Keep drilldowns tied to the displayed calculation.

Start with 30 seconds of freshness and at most five minutes of visibly dated prior data during refresh. For rolling windows, reuse the selection only as a prior result with its actual bounds and calculation time. Resolve new bounds once per refresh. Manual refresh bypasses freshness and joins any equivalent work already running.

Extend the existing metrics worker to accept deferred groups once, sharing reads across related cards. The interactive batch endpoint currently rejects background requests. Return a durable job ID, poll with backoff and replace the affected results on completion. Cap queue depth and concurrency per tenant. After 60 seconds stop automatic polling and offer **Check status** or **Retry**. Never automatically retry denied access, invalid definitions or hard evidence limits.

## Validation and rollout

Extend the [disposable benchmark](metrics-performance.md) with a nine-metric page over 2,500 tasks and 40 custom fields, mixed task/run pages with 17–19 metrics and rolling windows, and a 30-metric stress case. Include a large observation history, multiple viewers, concurrent task writes, cold and warm opens, and the actual UI proxy. Test worker failure, expired evidence, access changes and rapid navigation.

Ship the timeout protection first. Enable each optimized read behind a separate switch after parity tests. Compare p50 and p95, fresh completion rate, stale age, database load, memory and task write latency. Disable a fast path on a correctness mismatch or write regression while retaining the timeout protection. Consider precomputing popular dashboards only if measured cold loads still miss the targets.
