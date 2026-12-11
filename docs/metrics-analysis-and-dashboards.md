# Metric analysis and dashboards

Metrics **Analyze** opens a saved metric at an immutable revision. Agent breakdowns use that metric's attribution policy, resolve agent names, and include an explicit **Unknown agent** group. A single group remains visible. Select a group to see **What's counted** for it: the records behind that number, with each one marked counted or left out. Editing tasks afterwards does not change which records a result counted.

The number, horizontal bars, and table support current snapshots. Time charts require recorded history and a calendar bucket. Each group has a separate chronological series; missing values remain gaps. Funnel and distribution charts are available for matching measurements. Sorting and chart style update the presentation locally; changes to the query require **Run analysis**. The agent filter narrows the calculation; the group search only narrows the displayed rows.

**Save view** stores the pinned metric revision, breakdown, chart, sort, filters, and time settings separately from the metric. Updating the metric does not silently update existing views. Select the metric again to start a view of its latest revision.

Dashboards are configurable pages; see [Configurable dashboard pages](dashboard-pages.md) for layout editing, filters, and storage. While editing a page, **+ Add block** offers saved views alongside metrics. Adding a view copies its pinned configuration into the page's metric bindings, so later changes to the source view do not alter existing dashboards.

Page project and time filters apply to its metric blocks. A binding can narrow scope and override its time range; overrides are labeled. Current snapshots ignore historical dashboard dates and continue to describe current inventory. Dashboard metrics are fetched in a bounded batch with shared compatible database reads and independent formulas. Each block reports its own errors, and a saved, unchanged binding opens in Analyze from its detail drawer.

## Validation and attribution

Selecting **Assigned agent at journey entry** for a count exposes a journey count with required entry and finish conditions. It defaults to one journey per task and all started journeys, including open journeys. The builder requires explicit conditions before preview or save. This measures recorded journeys and can differ from a current inventory count.

Existing invalid definitions are not rewritten. Analyze flags missing journey context and opens a repair path. The user can define a journey or choose **Current assigned agent**. The shared validator rejects incompatible attribution in REST, MCP, saving, preview, and import. Event actor/outcome attribution requires event or journey evidence; execution attribution requires execution-capable grains. Included records with missing attribution remain in the total, with a separate known/unknown attribution count and warning.

## Persistence and API

The Explorer loads routing transitions and event mappings separately from fields and saved definitions, using the current scope. `/api/v1/metrics/catalog/routing` accepts `limit` (1–200, default 200 per collection) and `offset` (default 0). Its `routing_pagination.next_offset` is null when both collections are exhausted; otherwise use that offset with the same scope and limit. The UI exposes **Load more routing rules** and keeps failures and retries local to this list. Changing scope discards previous rows and cancels pending requests. Pages use priority descending, then ID; they are live reads, so restart discovery if routing rules change during pagination.

For compatibility, `/catalog` includes the first routing page by default, with the same pagination metadata, and accepts `routing_limit` / `routing_offset`. Set `include_routing=false` for core metadata only. MCP offers `agent_hq_list_metrics_routing_signals` for subsequent pages. Disabled overrides still suppress inherited defaults even when those overrides are on another page. Import/export resolves referenced event mappings directly within authorized scope, regardless of discovery page.

A saved view is a report resource with `presentation: "view"` and exactly one metric; a multi-metric report omits `presentation` (or uses `"report"`) and holds up to ten. Dashboards are separate page resources. `presentation: "dashboard"` and the widget `layout` field stay valid so older stored report revisions still load, but nothing renders them. Entries retain `metric_revision_id` and may include `id`, `metric_id`, `title`, `display`, and `view`.

Query requests accept `bucket` as an override (or null to remove a bucket). Saved report widgets apply their own group, filter, scope, and time settings. Global and widget population filters intersect. Contributor requests accept `group` as a JSON-encoded exact group key and filter before pagination. `metric_index` disambiguates repeated uses of the same metric revision.

Dashboard drilldowns recover missing, expired or revoked calculations by recalculating the affected binding with the same pinned definition and filters. The card, comparison and **What's counted** list switch to the new result together. Identical bindings share recovery, with one automatic attempt per query configuration; a subsequent failure offers an explicit refresh action. Permission and definition errors are not retried. An old request cannot replace results after filters change or the dashboard is closed.
