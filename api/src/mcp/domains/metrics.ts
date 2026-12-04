import { z } from 'zod';
import { dashboardSchema } from '../../domains/metrics/dashboards';
import type { McpDomainContext } from '../registrar';
import { metricSchema, metricsProfileSchema, metricsReportSchema, metricsPredicateSchema, metricsValueSchema } from '../../domains/metrics/inputSchemas';

const scopeFields = {
  project_id: z.number().int().positive().optional().describe('Project filter. A scoped credential always stays inside its assigned project, including when omitted.'),
  workflow_id: z.number().int().positive().optional().describe('Workflow instance filter.'),
  workflow_type: z.string().min(1).max(128).optional().describe('Canonical workflow type key.'),
  task_type: z.string().min(1).max(128).optional().describe('Canonical task type within the selected workflow/type.'),
  include_archived: z.boolean().optional().describe('Include closed/archived workflow records; defaults to true for historical reporting.'),
};
const scope = z.object(scopeFields).strict();
const id = z.string().min(1).max(200);
const queryFields = {
  definition: metricSchema.optional().describe('Draft metric definition; choose exactly one of definition, metric_revision_id, report_revision_id, or family_key. The catalog definition_contract includes full schemas and examples.'),
  metric_revision_id: id.optional().describe('Pinned immutable metric revision.'),
  report_revision_id: id.optional().describe('Pinned immutable report revision.'),
  family_key: z.string().min(1).max(128).optional().describe('Resolve this metric family through its scope bindings.'),
  scope: scope.optional(),
  from: z.string().optional().describe('Inclusive ISO timestamp with UTC offset; occurrence/journey metrics only. Current inventory requires an explicit created_at population predicate for a creation cohort.'),
  to: z.string().optional().describe('Exclusive ISO timestamp with UTC offset.'),
  as_of: z.string().optional().describe('Fixed ISO evaluation instant. Historical as_of is unavailable for current-state inventory.'),
  timezone: z.string().optional().describe('IANA timezone for calendar buckets; defaults to UTC.'),
  group_by: z.array(metricsValueSchema).max(3).optional().describe('At most three catalog field/value expressions; applies consistently to the result and contributors. Use {field:"agent_id"} to group by the metric attribution policy.'),
  bucket: z.enum(['hour','day','week','month']).nullable().optional().describe('Calendar bucket override for a saved historical metric. Null removes its time bucket. Current snapshots cannot be time series.'),
  filter: metricsPredicateSchema.optional().describe('An additional narrowing predicate; cannot broaden authorized project scope. Task-title regex: {field:"title",op:"matches_regex",value:"^(Lead|Proposal):",flags:"i"}. Patterns use RE2 syntax; flags i/m/s are optional. Put the predicate in definition.population to save it with a metric. Use explicit predicates, not signal_ref, in overrides.'),
  background: z.boolean().optional().describe('Queue bounded background evaluation; inspect status with agent_hq_get_metrics_query.'),
  profile_revision_id: id.optional().describe('Pinned measurement profile for symbolic signal references.'),
};
const pathId = (value: string): string => encodeURIComponent(value);

export function registerMetricsTools(ctx: McpDomainContext): void {
  const { api, registerTool, wrap } = ctx;
  const options = (...paths: string[]) => ({ domain: 'metrics', rest_paths: paths.map(path => `/api/v1/metrics${path}`) });
  registerTool(['agent_hq_list_metrics_catalog'], 'Read this before building metrics. Returns authorized canonical fields, workflow signals, recipes, scope choices and historical availability, plus definition_contract: self-contained JSON schemas and examples for metrics, population filters, formulas, attribution, journeys, profiles, saved views and dashboard widgets. Business success and blockage are configured, never inferred from status labels. Routing arrays are paginated; follow routing_pagination.next_offset with agent_hq_list_metrics_routing_signals. Set include_routing=false for fields and scope choices only. Requires telemetry.read.', { ...scopeFields, include_routing: z.boolean().optional(), routing_limit: z.number().int().min(1).max(200).optional(), routing_offset: z.number().int().min(0).optional() },
    args => wrap(() => api.metricsGet('/catalog', args))(), options('/catalog'));
  registerTool(['agent_hq_list_metrics_routing_signals'], 'Read a bounded page of authorized routing transitions and external event mappings for a selected scope. Follow routing_pagination.next_offset until null; limit applies to each collection. Requires telemetry.read.',
    { ...scopeFields, limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() },
    args => wrap(() => api.metricsGet('/catalog/routing', args))(), options('/catalog/routing'));
  registerTool(['agent_hq_validate_metrics_definition'], 'Validate a draft metric, canonical field references, scoped profile bindings and bounded formulas without calculating or activating it. Requires telemetry.query.',
    { definition: metricSchema, scope: scope.optional(), profile_revision_id: id.optional() }, args => wrap(() => api.metricsWrite('POST', '/definitions/validate', args))(), options('/definitions/validate'));
  registerTool(['agent_hq_preview_metric'], 'Preview a configured metric using the same evaluator and contributor evidence as the UI. Inspect numerator, denominator, exclusions, unknown history and calculation meaning before saving. Requires telemetry.query.', queryFields,
    args => wrap(() => api.metricsWrite('POST', '/queries/preview', args))(), options('/queries/preview'));
  registerTool(['agent_hq_query_metrics'], 'Calculate a draft, pinned metric/report revision or effective metric family within authorized scope. Returns exact values, coverage, versions, freshness and a retained query ID for consistent contributor inspection. Requires telemetry.query.', queryFields,
    args => wrap(() => api.metricsWrite('POST', '/queries', args))(), options('/queries'));
  registerTool(['agent_hq_get_metrics_query'], 'Read a retained metrics result or queued/running query status. Expired results require recalculation; existing query IDs never bypass current source access. Requires telemetry.read.', { query_id: id },
    ({ query_id }) => wrap(() => api.metricsGet(`/queries/${pathId(query_id)}`))(), options('/queries/:id'));
  registerTool(['agent_hq_cancel_metrics_query'], 'Cancel an authorized pending metrics evaluation. Does not modify tasks or workflow execution. Requires telemetry.query.', { query_id: id },
    ({ query_id }) => wrap(() => api.metricsWrite('DELETE', `/queries/${pathId(query_id)}`))(), options('/queries/:id'));
  registerTool(['agent_hq_get_metrics_contributors'], 'Inspect the records and inclusion/exclusion explanations retained for a specific calculation. Contributors use the original pinned values and time boundary while rechecking current access. Requires telemetry.read.',
    { query_id: id, offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional(), metric_revision_id: id.optional(), metric_index: z.number().int().min(0).optional(), included: z.boolean().optional(), group: z.string().max(4096).optional().describe('Exact result group key encoded as a JSON array, for example [42] or [null]. Filters before pagination.') },
    ({ query_id, ...params }) => wrap(() => api.metricsGet(`/queries/${pathId(query_id)}/contributors`, params))(), options('/queries/:id/contributors'));

  // Tool names read agent_hq_<verb>_metric(s) for metrics and agent_hq_<verb>_metrics_<kind> for the rest.
  for (const [collection, singular, capability, toolNouns, toolNoun] of [
    ['metrics', 'metric', 'telemetry.manage_metrics', 'metrics', 'metric'],
    ['profiles', 'profile', 'telemetry.manage_metrics', 'metrics_profiles', 'metrics_profile'],
    ['reports', 'report', 'telemetry.manage_reports', 'metrics_reports', 'metrics_report'],
    ['dashboards', 'dashboard', 'telemetry.manage_reports', 'metrics_dashboards', 'metrics_dashboard'],
  ] as const) {
    const definitionSchema = singular === 'metric' ? metricSchema : singular === 'profile' ? metricsProfileSchema : singular === 'dashboard' ? dashboardSchema : metricsReportSchema;
    registerTool([`agent_hq_list_${toolNouns}`], `List saved ${collection} visible in the selected project/workflow scope, including inherited definitions. Requires telemetry.read.`, scopeFields,
      args => wrap(() => api.metricsGet(`/${collection}`, args))(), options(`/${collection}`));
    registerTool([`agent_hq_get_${toolNoun}`], `Read one saved ${singular} and its immutable revisions. Requires telemetry.read.`, { definition_id: id },
      ({ definition_id }) => wrap(() => api.metricsGet(`/${collection}/${pathId(definition_id)}`))(), options(`/${collection}/:id`));
    registerTool([`agent_hq_save_${toolNoun}`], `Save a new named ${singular} with an immutable initial revision. ${singular === 'dashboard' ? 'Versioned dashboard page: appearance, sections, weighted columns, typed blocks (including task_list), an optional relative range (24h/48h/7d/30d) that also limits snapshot metrics to records created in it, and up to 30 pinned metric bindings. Data calculations are separate from page layout.' : singular === 'profile' ? 'Profile definition is {signals:{name:predicate}}.' : singular === 'report' ? 'Reports pin metric revisions. Set presentation to view for a saved single-metric view, or omit it for a multi-metric report (up to 10). Do not build dashboards here: use agent_hq_save_metrics_dashboard, since the UI only shows dashboard pages. Entries support id, metric_id, metric_revision_id, title, display (card/table/bar/line/funnel/distribution) and view (group_by, bucket, filter, scope, from, to, timezone, sort). Line charts require historical metrics and a bucket; snapshot counts cannot have historical trends.' : 'Metric definition uses the catalog expression contract; success, rework and denominator remain explicit.'} Requires ${capability}.`,
      { key: z.string().min(1).max(128), name: z.string().min(1).max(200), description: z.string().max(4000).optional(), scope: scope.optional(), definition: definitionSchema, ...(singular === 'metric' ? { profile_revision_id: id.optional() } : {}) },
      args => wrap(() => api.metricsWrite('POST', `/${collection}`, args))(), options(`/${collection}`));
    registerTool([`agent_hq_revise_${toolNoun}`], `Create an immutable new revision of a saved ${singular}. Supply the current expected revision to prevent lost updates. Existing pinned reports/bindings remain on their selected versions. Requires ${capability}.`,
      { definition_id: id, expected_revision_id: id, definition: definitionSchema, name: z.string().min(1).max(200).optional(), description: z.string().max(4000).optional(), ...(singular === 'metric' ? { profile_revision_id: id.optional() } : {}) },
      ({ definition_id, ...body }) => wrap(() => api.metricsWrite('POST', `/${collection}/${pathId(definition_id)}/revisions`, body))(), options(`/${collection}/:id/revisions`));
    registerTool([`agent_hq_archive_${toolNoun}`], `Archive a saved ${singular} while preserving revisions referenced by historical calculations. Requires ${capability}.`, { definition_id: id },
      ({ definition_id }) => wrap(() => api.metricsWrite('DELETE', `/${collection}/${pathId(definition_id)}`))(), options(`/${collection}/:id`));
  }
  registerTool(['agent_hq_list_metrics_bindings'], 'Inspect inherited and overriding metric-family bindings for a selected scope. A disabled binding explicitly suppresses inheritance. Requires telemetry.read.', scopeFields,
    args => wrap(() => api.metricsGet('/bindings', args))(), options('/bindings'));
  registerTool(['agent_hq_preview_metrics_binding'], 'Explain the winning metric binding, its origin, shadowed defaults, and deeper overrides for a selected context. Optionally preview an unsaved override without changing configuration. Requires telemetry.read.',
    {family_key:z.string().min(1).max(128),scope,override:z.object({metric_revision_id:id.nullable().optional(),profile_revision_id:id.nullable().optional(),disabled:z.boolean().optional()}).strict().optional()},
    args=>wrap(()=>api.metricsWrite('POST','/bindings/preview',args))(),options('/bindings/preview'));
  registerTool(['agent_hq_save_metrics_binding'], 'Bind a metric revision and optional pinned profile to a project/workflow scope, or explicitly disable inheritance. Supply expected_version when replacing a binding. This does not alter routing configuration. Requires telemetry.manage_metrics.',
    { family_key: z.string().min(1).max(128), scope, metric_revision_id: id.nullable().optional(), profile_revision_id: id.nullable().optional(), disabled: z.boolean().optional(), expected_version: z.number().int().min(0).optional() },
    args => wrap(() => api.metricsWrite('PUT', '/bindings', args))(), options('/bindings'));
  registerTool(['agent_hq_list_metrics_snapshots'], 'List retained frozen report snapshots visible in the authorized project. Requires telemetry.read.', { report_id: id.optional() },
    ({ report_id }) => wrap(() => api.metricsGet(report_id ? `/reports/${pathId(report_id)}/snapshots` : '/snapshots'))(), options('/reports/:id/snapshots', '/snapshots'));
  registerTool(['agent_hq_freeze_metrics_report'], 'Freeze a completed calculation of a saved report using its pinned definitions and retained contributor evidence. Snapshot expiry follows operator retention settings. Requires telemetry.manage_reports.',
    { report_id: id, query_id: id, report_revision_id: id.optional().describe('Expected pinned report revision for this completed query. A mismatch is rejected before freezing; omission preserves existing behavior.') }, ({ report_id, ...body }) => wrap(() => api.metricsWrite('POST', `/reports/${pathId(report_id)}/snapshots`, body))(), options('/reports/:id/snapshots'));
  registerTool(['agent_hq_get_metrics_coverage'], 'Read capture boundaries, historical gaps, pending evidence and backfill status for the selected scope. A healthy worker does not prove missing old history exists. Requires telemetry.read.', scopeFields,
    args => wrap(() => api.metricsGet('/coverage', args))(), options('/coverage'));
  registerTool(['agent_hq_export_metrics_definitions'], 'Export selected authorized metrics, profiles and reports with their dependencies for explicit remapping to another workflow/project. Does not export task records. Requires telemetry.export.',
    { scope: scope.optional(), metric_ids: z.array(id).max(100).optional(), report_ids: z.array(id).max(100).optional(), dashboard_ids: z.array(id).max(100).optional(), profile_ids: z.array(id).max(100).optional() },
    args => wrap(() => api.metricsWrite('POST', '/export', args))(), options('/export'));
  registerTool(['agent_hq_import_metrics_definitions'], 'Import an exported metrics package into a destination scope with explicit canonical reference mappings. The API revalidates every reference and keeps unresolved definitions from activation. Requires telemetry.manage_metrics and telemetry.manage_reports.',
    { bundle: z.unknown().describe('Previously exported metrics package.'), scope, reference_map: z.record(z.string(), z.string()).describe('Map source canonical field/status/workflow reference IDs to destination IDs.') },
    args => wrap(() => api.metricsWrite('POST', '/import', args))(), options('/import'));
}
