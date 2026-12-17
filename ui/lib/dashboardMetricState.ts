import type { MetricDefinition, MetricsQuery, MetricsResult } from './metricsTypes';

export interface DashboardMetricState { definition?: MetricDefinition; result?: MetricsResult; query?: MetricsQuery; error?: string; busy: boolean; background?: boolean; jobId?: string; transient?: boolean; retryable?: boolean }
export interface DashboardMetricSnapshot { requestKey: string; data: Record<string, DashboardMetricState> }

/** Reuse visible values only while refreshing exactly the same pinned queries. */
export function beginDashboardRefresh(previous: DashboardMetricSnapshot, requestKey: string, bindingIds: string[]): DashboardMetricSnapshot {
  return { requestKey, data: Object.fromEntries(bindingIds.map(id => [id, {
    ...(previous.requestKey === requestKey ? previous.data[id] : undefined), busy: true, error: undefined,
  }])) };
}

/** A failed refresh can retain its previous value, but must display the failure. */
export function finishDashboardMetric(previous: DashboardMetricState | undefined, next: DashboardMetricState): DashboardMetricState {
  const prior = previous?.result;
  const valid = prior && (!prior.as_of || Date.now() - Date.parse(prior.as_of) < 300000)
    && (!prior.expires_at || Date.parse(prior.expires_at) > Date.now());
  return { ...next, result: next.result ?? (next.error && valid ? prior : undefined) };
}
