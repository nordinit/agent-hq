# Configurable dashboard pages

The Dashboard route now uses the Operational Overview visual style with configurable pages. Choose Operational overview, an existing dashboard, or New dashboard. Select a number or comparison cell to inspect exact values, the breakdown, and **What's counted**: the records behind the number, as of when it was calculated.

## Editing

Select **Edit layout** to show the page and block settings. Add content with **+ Add block** or `/` outside a text field. Available content includes pinned metrics, saved single-metric views, comparison tables, operational statistics and lists, task lists, headings, Markdown notes, callouts, dividers, and links. A task list shows the newest matching tasks with a link to each task. Filter by status, task type, workflow and assignee. Leave statuses empty to include every stage. Choose **Assignee → Me** to make a shared list show each signed-in person their own tasks within their access scope. Under each title it shows, by choice, the blocker or latest outcome (default), only the latest outcome, or one task field such as a research verdict (`detail: {kind: 'outcome'}` or `{kind: 'field', key}`). Unlike operational blocks, task lists work on workflow-scoped pages.

Sections contain one to four independently stacked columns. Drag a block by its handle, use Earlier/Later buttons, or choose Move to column in its settings. Column proportion sliders also support keyboard arrow keys. Page settings control width and density; block settings control titles, card/plain appearance, accents, icons, precision, display type, and source overrides. Comparison settings select metric columns, ordering, and the visible row limit. Undo/redo applies to edits during the current editing session.

**Save layout** creates an immutable revision and checks the expected prior revision. Cancel returns to the starting layout. Unsaved changes prevent switching dashboards and prompt before following links or leaving the page. The selected dashboard is remembered in this browser and can be opened with `/?dashboard=<id>`.

## Data behavior

- Layout changes do not recalculate metrics. Shared bindings and identical query requests reuse a result. Up to ten distinct metric requests are sent to `/queries/batch`; compatible reads share one database snapshot and request-local raw-data cache, while each binding retains its own result and contributor proof. Source/filter changes are debounced and obsolete responses are ignored.
- Refreshing the same queries keeps existing values visible with a refresh indicator. Refresh failures are displayed alongside the previous value; changing the scope or pinned queries clears it immediately.
- Metric definitions, scope enforcement, ratios, exact decimal values, and evidence retention remain the existing metrics engine's responsibility. Rounding affects only dashboard display. Missing and zero-denominator values remain unavailable.
- Comparison tables align exact group keys and refuse incompatible group, time-basis, attribution, scope, or time-window combinations. Each metric keeps its own population; the UI labels this explicitly. Columns never average ratios together.
- The **Time range** control offers All time, Last 24 hours, Last 48 hours, Last 7 days, Last 30 days, and custom UTC dates. A page saves a relative choice as `range` (`24h`, `48h`, `7d` or `30d`) and resolves it each time it loads or refreshes, so the window keeps moving; `range` and `from`/`to` are mutually exclusive. Historical metrics receive the window as `from`/`to`. Current snapshots have no occurrence time, so any page range limits them to the records created inside it (a `created_at` population filter added to the query, combined with the binding's own filter). Without a range, snapshots stay unfiltered. Viewing filters are temporary; editing changes the page's saved defaults.
- Operational blocks use the existing statistics and completed-task endpoints and support project scope. They are unavailable on workflow/task-type-scoped pages. Create a project-scoped page to combine operational blocks with narrower, individually scoped metric bindings.
- Detail drawers retain the full calculation, coverage, quality warnings, and contributor evidence. Ratio contributors show numerator/denominator components rather than incorrectly formatting numerator counts as percentages. Saved, unchanged sources can open in Analyze; temporary filter overrides stay in the current result drawer.

## Storage, API, and rollout

Dashboard startup requests `/api/v1/metrics/catalog?include_routing=false`. Routing-rule discovery is optional and is not used to compile or calculate dashboard metrics, so a large rule catalog or a discovery failure cannot block dashboard metadata or calculations. This requires no data migration.

Migration `35-dashboard-pages.sql` permits `kind=dashboard` in the existing metric revision store. It does not rewrite saved reports or metrics. Apply the migration and deploy the API before the new UI. A migration regression test verifies existing report revisions and metric pins remain identical.

Migration `41-telemetry-outcome-evidence.sql` adds a compact, trigger-maintained outcome-evidence projection to observations. Current task metrics that only inspect historical outcomes read this projection; other historical expressions keep the full loader. Observation identities, correction chains, causal outcomes and project authorization remain intact. During upgrades, old rows use an equivalent computed projection until `node api/dist/tooling/backfillMetricsOutcomeEvidence.js` completes its 500-row batches. Run that backfill before measuring dashboard latency. Interactive SQL statements retain a five-second timeout; background statements retain thirty seconds. Rollback application releases must carry the applied migration file, even though the extra column is backward compatible.

`POST /api/v1/metrics/queries/batch` accepts `{queries:[{binding_id,query}]}` with unique binding IDs and at most ten interactive metric-revision queries. It returns `{as_of,results:[{binding_id,response|error}]}`. Each response has its own retained query ID, so existing contributor and recovery APIs remain unchanged. Metric errors and SQL timeouts are isolated with savepoints; successful cards remain available. No query cache survives the request.

Migration `42-telemetry-invalidation-scan.sql` checks affected source manifests together and materializes canonical source access once per mutation. This prevents repeated full-context scans under the tenant publication lock when tasks change agents. Same-project changes preserve proofs; moves and deletions still revoke them. The five-second budget is per SQL statement, including lock waits, not an overall HTTP deadline. Carry this migration in rollback releases as well.

Dashboard endpoints are under `/api/v1/metrics/dashboards`: list, create, read, revise (`/:id/revisions`), and archive. They use `telemetry.read` and `telemetry.manage_reports`. Equivalent MCP tools and the catalog's `dashboard` JSON schema expose the same contract. Export accepts `dashboard_ids` and includes pinned metric dependencies; import remaps dependencies using the existing scope and reference validation.

Dashboards exist only as page documents. Reports saved with `presentation: "dashboard"` by the retired widget editor remain stored and valid, but the Dashboard route no longer opens them; recreate one as a page to show it.

Page documents have a schema version, appearance, scope/date defaults, metric bindings, and a section/column/block tree. Limits are 24 sections, 80 blocks total, 40 blocks per column, and 30 metric bindings (reports and saved views keep 10). The UI still sends metric queries to `/queries/batch` in groups of ten. Column weights are integers totaling 12 per section. Block/column/section identities must be unique. Link blocks accept HTTP(S) URLs and local paths.

Rolling back the UI does not require deleting new page documents or reversing the additive resource-kind migration. Autosaved drafts, a revision-history/restore UI, reusable sections, richer text/image editing, and simultaneous collaborative editing remain follow-on work.

## Isolated preview and verification

`api/scripts/dashboard-smoke-server.ts` creates a disposable PostgreSQL test database with nine synthetic Agency metrics on an Agency dashboard page (six summary cards, a query comparison table beside three outcome rates, and a collapsed note), retaining real query and contributor behavior. It never selects a saved Agent HQ database. Set `AGENT_HQ_TEST_PG_URL` to the test PostgreSQL server and run the script with `tsx`; it prints the preview URL and serves on loopback port 56183. Stop it with SIGINT/SIGTERM to close workers and remove its owned test database.

Run a separate UI preview with `AGENT_HQ_INTERNAL_BASE_URL=http://127.0.0.1:56183`, `AGENT_HQ_NEXT_DIST_DIR=.next/dashboard-preview`, and Next's development server on loopback port 3560. The optional distribution directory keeps preview builds separate from ordinary app output.

Automated coverage includes exact decimal presentation, block movement/removal, column budgets, immutable pins, revision conflicts, scoped access, migration preservation, import/export remapping, and MCP contracts. Browser checks cover card/details rendering, group-specific contributors, note insertion and movement, formatting, save/reload, dragging, resizing, undo/redo, unsaved navigation, and narrow layouts. Screenshots use the synthetic preview data.
