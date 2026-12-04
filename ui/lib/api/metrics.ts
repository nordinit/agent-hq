import { getApiBase } from './http';
import { isUiSessionExpired, redirectToLogin } from '../sessionExpiry';
import type { DashboardDocument, SavedDashboard } from '../dashboardTypes';
import { metricsScopeQuery } from '../metricsPresentation';
import type { MetricsRoutingCatalog } from '../metricsTypes';
import type { DefinitionValidation, MetricDefinition, MetricsBinding, MetricsBindingPreview, MetricsBindingPreviewRequest, MetricsBatchRequest, MetricsBatchResponse, MetricsCatalog, MetricsContributors, Metric, MetricsProfile, MetricsQuery, MetricsQueryResponse, MetricsReport, MetricsReportDefinition, MetricsResource, MetricsScope } from '../metricsTypes';

const BASE = '/api/v1/metrics';
export class MetricsApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number, readonly details?: unknown) { super(message); this.name = 'MetricsApiError'; }
}
async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBase()}${BASE}${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...options?.headers } });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    if (isUiSessionExpired(response.status, body)) redirectToLogin();
    const error = body?.error;
    let message = typeof error === 'string' ? error : error?.message ?? body?.message ?? `Metrics request failed (${response.status}).`;
    if (Array.isArray(body?.issues)) message += '\n' + body.issues.map((issue: { path?: unknown; message?: string }) => `${Array.isArray(issue.path) ? issue.path.join('.') : issue.path ?? ''}: ${issue.message ?? 'Invalid value'}`).join('\n');
    throw new MetricsApiError(message, error?.code ?? body?.code ?? 'request_failed', response.status, body?.issues ?? body?.details);
  }
  return body as T;
}
const post = <T>(path: string, body: unknown, signal?: AbortSignal) => request<T>(path, { method: 'POST', body: JSON.stringify(body), signal });
const scopeQuery = (scope?: MetricsScope) => metricsScopeQuery({ ...scope });
type ResourceKind = 'metrics' | 'profiles' | 'reports' | 'dashboards';

export const metricsClient = {
  getDashboards: (scope?: MetricsScope, signal?: AbortSignal) => request<{ dashboards: SavedDashboard[] }>(`/dashboards${scopeQuery(scope)}`, { signal }),
  createDashboard: (data: { key: string; name: string; scope: MetricsScope; definition: DashboardDocument }) => post<SavedDashboard>('/dashboards', data),
  reviseDashboard: (id: string, data: { name: string; definition: DashboardDocument; expected_revision_id: string }) => post<SavedDashboard>(`/dashboards/${encodeURIComponent(id)}/revisions`, data),
  getMetricsCatalog: (scope?: MetricsScope, signal?: AbortSignal) => request<MetricsCatalog>(`/catalog${metricsScopeQuery({ ...scope, include_routing: false })}`, { signal }),
  getMetricsRoutingCatalog: (scope?: MetricsScope, page: { limit?: number; offset?: number } = {}, signal?: AbortSignal) => request<MetricsRoutingCatalog>(`/catalog/routing${metricsScopeQuery({ ...scope, ...page })}`, { signal }),
  validateMetricsDefinition: (definition: MetricDefinition, scope: MetricsScope) => post<DefinitionValidation & { description?: string }>('/definitions/validate', { definition, scope }),
  previewMetrics: (query: MetricsQuery, signal?: AbortSignal) => post<MetricsQueryResponse>('/queries/preview', query, signal),
  queryMetricsBatch: (batch: MetricsBatchRequest, signal?: AbortSignal) => post<MetricsBatchResponse>('/queries/batch', batch, signal),
  queryMetrics: (query: MetricsQuery, signal?: AbortSignal) => post<MetricsQueryResponse>('/queries', query, signal),
  getMetricsQuery: (id: string, signal?: AbortSignal) => request<MetricsQueryResponse>(`/queries/${encodeURIComponent(id)}`, { signal }),
  cancelMetricsQuery: (id: string) => request<{ cancelled: boolean }>(`/queries/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getMetricsContributors: (id: string, options: { offset?: number; limit?: number; metric_revision_id?: string; metric_index?: number; included?: boolean; group?: string } = {}, signal?: AbortSignal) => request<MetricsContributors>(`/queries/${encodeURIComponent(id)}/contributors${metricsScopeQuery(options)}`, { signal }),
  getMetrics: (scope?: MetricsScope, signal?: AbortSignal) => request<{ metrics: Metric[] }>(`/metrics${scopeQuery(scope)}`, { signal }),
  getMetricsReports: (scope?: MetricsScope, signal?: AbortSignal) => request<{ reports: MetricsReport[] }>(`/reports${scopeQuery(scope)}`, { signal }),
  getMetricsProfiles: (scope?: MetricsScope, signal?: AbortSignal) => request<{ profiles: MetricsProfile[] }>(`/profiles${scopeQuery(scope)}`, { signal }),
  getMetricsResource: <T>(kind: ResourceKind, id: string) => request<MetricsResource<T>>(`/${kind}/${encodeURIComponent(id)}`),
  createMetric: (data: { key: string; name: string; scope: MetricsScope; definition: MetricDefinition }) => post<Metric>('/metrics', data),
  reviseMetric: (id: string, data: { definition: MetricDefinition; expected_revision_id: string }) => post<Metric>(`/metrics/${encodeURIComponent(id)}/revisions`, { ...data, name: data.definition.name }),
  createMetricsReport: (data: { key: string; name: string; scope: MetricsScope; definition: MetricsReportDefinition }) => post<MetricsReport>('/reports', data),
  reviseMetricsReport: (id: string, data: { definition: MetricsReportDefinition; expected_revision_id: string; name?: string }) => post<MetricsReport>(`/reports/${encodeURIComponent(id)}/revisions`, data),
  saveMetricsProfile: (data: { key: string; name: string; scope: MetricsScope; definition: MetricsProfile['definition'] }, existing?: MetricsProfile) => existing ? post<MetricsProfile>(`/profiles/${encodeURIComponent(existing.id)}/revisions`, { name: data.name, definition: data.definition, expected_revision_id: existing.latest_revision_id }) : post<MetricsProfile>('/profiles', data),
  archiveMetricsResource: (kind: ResourceKind, id: string) => request<{ ok: boolean }>(`/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getMetricsBindings: (scope?: MetricsScope, signal?: AbortSignal) => request<{ bindings: MetricsBinding[] }>(`/bindings${scopeQuery(scope)}`, { signal }),
  previewMetricsBinding: (data: MetricsBindingPreviewRequest, signal?: AbortSignal) => post<MetricsBindingPreview>('/bindings/preview', data, signal),
  saveMetricsBinding: (binding: MetricsBinding & { expected_version?: number }) => request<{ binding: MetricsBinding }>('/bindings', { method: 'PUT', body: JSON.stringify(binding) }),
  getMetricsCoverage: (scope?: MetricsScope, signal?: AbortSignal) => request<Record<string, unknown>>(`/coverage${scopeQuery(scope)}`, { signal }),
  getMetricsSnapshots: (id: string) => request<{ snapshots: Record<string, unknown>[] }>(`/reports/${encodeURIComponent(id)}/snapshots`),
  freezeMetricsReport: (id: string, data: { query_id: string; name?: string; report_revision_id?: string }) => post<Record<string, unknown>>(`/reports/${encodeURIComponent(id)}/snapshots`, data),
  exportMetrics: (data: { scope: MetricsScope; metric_ids?: string[]; report_ids?: string[]; profile_ids?: string[]; dashboard_ids?: string[] }) => post<Record<string, unknown>>('/export', data),
  importMetrics: (data: { bundle: unknown; scope: MetricsScope; reference_map: Record<string, string> }) => post<Record<string, unknown>>('/import', data),
};
