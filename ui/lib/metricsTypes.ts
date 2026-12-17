// Generated from the canonical API contract; UI Docker builds need no API source files.
export type { MetricDefinition, Predicate, ValueExpression, ValueBasis, Scalar, Contribution, GroupResult, MetricResult, DefinitionValidation } from './metrics-contracts/contracts';
import type { MetricDefinition, Predicate, MetricResult, Contribution, ValueExpression } from './metrics-contracts/contracts';

export interface MetricsScope {
  project_id?: number;
  workflow_id?: number;
  workflow_type?: string;
  task_type?: string;
  include_archived?: boolean;
}
export interface MetricsCatalogEntry {
  id: string;
  key: string;
  label: string;
  type?: string;
  unit?: string | null;
  scope?: MetricsScope;
  bases?: string[];
  value_bases?: string[];
  options?: string[];
  retired?: boolean;
  supported_grains?: string[];
}
export interface MetricsCatalog {
  fields: MetricsCatalogEntry[];
  statuses: MetricsCatalogEntry[];
  outcomes: MetricsCatalogEntry[];
  projects: { id: number; name: string }[];
  workflows: { id: number; name: string; project_id: number; workflow_type: string }[];
  workflow_types: { key: string; name: string; project_id?: number }[];
  task_types: { key: string; label?: string; workflow_type?: string }[];
  agents: { id: number; name: string; project_id?: number }[];
  recipes: { key: string; name: string; description?: string }[];
  core_metrics: MetricDefinition[];
  routing_transitions?: MetricsRoutingSignal[];
  event_mappings?: MetricsRoutingSignal[];
  routing_pagination?: MetricsRoutingCatalog['routing_pagination'] | null;
  coverage?: Record<string, unknown>;
  operations?: string[];
}
export interface MetricsRoutingSignal { id: string; label: string; predicate: Predicate; enabled: boolean; scope: MetricsScope }
export interface MetricsRoutingCatalog {
  routing_transitions: MetricsRoutingSignal[];
  event_mappings: MetricsRoutingSignal[];
  routing_pagination: { limit: number; offset: number; has_more: boolean; next_offset: number | null };
}
export interface MetricsRevision<T> {
  id: string;
  revision: number;
  definition: T;
  created_at?: string;
}
export interface MetricsResource<T> {
  id: string;
  key: string;
  name: string;
  description?: string;
  project_id?: number | null;
  scope?: MetricsScope;
  latest_revision_id: string;
  revision: number;
  definition: T;
  revisions?: MetricsRevision<T>[];
  archived_at?: string | null;
}
export type Metric = MetricsResource<MetricDefinition>;
export type MetricsProfile = MetricsResource<{ signals: Record<string, Predicate> }>;
export type MetricsDisplay = 'card' | 'table' | 'bar' | 'line' | 'funnel' | 'distribution';
export interface MetricsView {
  group_by?: ValueExpression[];
  bucket?: MetricDefinition['bucket'] | null;
  filter?: Predicate;
  scope?: MetricsScope;
  from?: string;
  to?: string;
  timezone?: string;
  sort?: 'value_desc' | 'value_asc' | 'label';
}
export interface MetricsWidget {
  id?: string;
  metric_id?: string;
  metric_revision_id: string;
  title?: string;
  display?: MetricsDisplay;
  view?: MetricsView;
  layout?: { width: 4 | 6 | 12; height: 'compact' | 'regular' | 'tall' };
}
export interface MetricsReportDefinition {
  metrics: MetricsWidget[];
  presentation?: 'report' | 'view' | 'dashboard';
  scope?: MetricsScope;
  from?: string;
  to?: string;
  timezone?: string;
  group_by?: ValueExpression[];
}
export type MetricsReport = MetricsResource<MetricsReportDefinition>;
export interface MetricsQuery {
  definition?: MetricDefinition;
  metric_revision_id?: string;
  report_revision_id?: string;
  family_key?: string;
  scope?: MetricsScope;
  from?: string;
  to?: string;
  as_of?: string;
  timezone?: string;
  group_by?: ValueExpression[];
  filter?: Predicate;
  bucket?: MetricDefinition['bucket'] | null;
  background?: boolean;
}
export interface MetricsResult extends MetricResult {
  query_id: string;
  title?: string;
  metric_revision_id?: string;
  definition?: MetricDefinition;
  expires_at?: string;
  explanation?: string;
  versions?: Record<string, unknown>;
  state?: string;
  status?: string;
  display?: MetricsDisplay;
  scope?: MetricsScope;
  binding_id?: string;
}
export interface MetricsQueryResponse extends Partial<MetricsResult> {
  query_id: string;
  results?: MetricsResult[];
  error?: string | { code?: string; message?: string };
  unbound?: number;
  disabled?: number;
}
export interface MetricsBatchRequest {
  dashboard?: {revision?:string;refresh?:boolean;range?:'24h'|'48h'|'7d'|'30d';anchor?:string;from?:string;to?:string};
  queries: Array<{ binding_id: string; query: MetricsQuery; job_id?:string }>;
}
export interface MetricsBatchResponse {
  as_of: string;
  results: Array<{ binding_id: string; job_id?:string; query?:MetricsQuery; response?: MetricsQueryResponse; error?: { code: string; message: string } }>;
}
export interface MetricsContributors {
  contributors: Contribution[];
  total: number;
  offset: number;
  limit: number;
  has_more?: boolean;
}
export interface MetricsBinding {
  id?: string;
  family_key: string;
  scope: MetricsScope;
  metric_revision_id?: string | null;
  profile_revision_id?: string | null;
  disabled?: boolean;
  version?: number;
  precedence?: number;
  validation_state?: 'active' | 'needs_attention';
  validation_issues?: string[];
}
export interface MetricsBindingResolution {
  winner: MetricsBinding | null;
  origin: 'exact' | 'inherited' | 'unbound';
  shadowed: MetricsBinding[];
  narrower: MetricsBinding[];
}
export interface MetricsBindingPreviewRequest {
  family_key: string;
  scope: MetricsScope;
  override?: { metric_revision_id?: string | null; profile_revision_id?: string | null; disabled: boolean };
}
export interface MetricsBindingPreview {
  family_key: string;
  scope: MetricsScope;
  current: MetricsBindingResolution;
  proposed?: MetricsBindingResolution;
  effect?: 'create' | 'replace' | 'disable' | 'unchanged';
}
