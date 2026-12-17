import type { DashboardDocument } from './dashboardTypes';
import type { DashboardMetricState } from './dashboardMetricState';
import type { MetricsBatchRequest, MetricsBatchResponse, MetricsQuery, MetricsScope, Predicate } from './metricsTypes';
import { metricsResponseResults, metricsScopeConflict, metricsScopeConflictMessage } from './metricsViews.ts';

type Request = MetricsBatchRequest['queries'][number];
type FetchBatch = (batch: MetricsBatchRequest, signal: AbortSignal) => Promise<MetricsBatchResponse>;
type Publish = (id: string, next: DashboardMetricState) => void;

// The API resolves the pinned definition and applies the page's dates. This
// avoids waiting for the entire editor library or fetching revision histories.
export function dashboardQuery(binding: DashboardDocument['metrics'][number], scope: MetricsScope, timezone: string): MetricsQuery {
  const view = binding.view ?? {};
  const conflict = metricsScopeConflict(view.scope, scope);
  if (conflict) throw new Error(metricsScopeConflictMessage(conflict));
  const include_archived = scope.include_archived === false ? false : view.scope?.include_archived ?? scope.include_archived;
  return {
    metric_revision_id: binding.metric_revision_id,
    scope: { ...scope, ...view.scope, include_archived },
    timezone: view.timezone ?? timezone, group_by: view.group_by, bucket: view.bucket,
    filter: view.filter, from: view.from, to: view.to,
  };
}

/** Use the actual window attached to the proof. For current inventory the API
 * encodes a page range as required creation-time bounds in the population. */
export function dashboardComparisonWindow(query: MetricsQuery) {
  const bounds: string[] = [];
  function visit(filter: Predicate) {
    if ('all' in filter) filter.all.forEach(visit);
    else if ('field' in filter && filter.field === 'created_at' && (!filter.basis || filter.basis === 'current')
      && ['gt','gte','lt','lte'].includes(filter.op)) bounds.push(JSON.stringify([filter.op,filter.value]));
  }
  if (query.filter) visit(query.filter);
  return JSON.stringify([query.scope, query.from, query.to, query.timezone, bounds.sort()]);
}

export const dashboardSignal = (parent: AbortSignal, ms = 5000) =>
  AbortSignal.any([parent, AbortSignal.timeout(Math.max(1, ms))]);

export function dashboardError(error: unknown) {
  return error instanceof Error && error.name === 'TimeoutError' ? 'Request timed out. Please retry.'
    : error instanceof Error ? error.message : 'Could not load dashboard data.';
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Poll only active IDs. A poll can never enqueue a second calculation. */
export async function loadDashboardBatch(batch: MetricsBatchRequest, fetchBatch: FetchBatch, signal: AbortSignal, publish: Publish,
  options: {pollMs?: number; budgetMs?: number; initialMs?: number} = {}) {
  const until = Date.now() + (options.budgetMs ?? 60000);
  let requests = batch.queries;
  let delay = options.pollMs ?? 250;
  let failedPolls = 0;
  const previous = new Map<string, DashboardMetricState>();
  const fail = (item: Request, error: string, clear = false) => {
    const last = previous.get(item.binding_id);
    const keep = !clear && last?.result && Date.now() - Date.parse(last.result.as_of) < 300000;
    publish(item.binding_id, { ...(keep ? last : {}), transient: !clear, busy: false, background: false, error, jobId: clear ? undefined : item.job_id });
  };
  while (requests.length && !signal.aborted) {
    if (Date.now() >= until) {
      for (const item of requests) fail(item, 'Still calculating. Check status to continue.');
      return;
    }
    const polling = !!requests[0].job_id;
    try {
      const deadline = Math.min(polling ? 5000 : options.initialMs ?? 5000, until - Date.now());
      const response = await fetchBatch({ ...batch, queries: requests }, dashboardSignal(signal, deadline));
      if (signal.aborted) return;
      const byId = new Map(response.results.map(item => [item.binding_id, item]));
      const pending: Request[] = [];
      for (const request of requests) {
        const id = request.binding_id;
        const item = byId.get(id);
        if (!item) { fail(request, 'No result returned. Retry this card.', true); continue; }
        try {
          const result = item.response ? metricsResponseResults(item.response)[0] : undefined;
          if (!result && !item.job_id) {
            const limited = item.error?.code === 'dashboard_timeout' || item.error?.code === 'query_failed';
            fail({...request, job_id: undefined}, item.error?.message ?? 'No result returned. Retry this card.', !limited);
            continue;
          }
          if (item.job_id) pending.push({ ...request, job_id: item.job_id });
          if (polling && item.job_id && !result && previous.has(id)) continue;
          const next: DashboardMetricState = {
            definition: result?.definition, query: item.query ?? request.query, result,
            busy: false, background: !!item.job_id, jobId: item.job_id, error: item.error?.message,
          };
          previous.set(id, next);
          publish(id, next);
        } catch (error) { fail(request, dashboardError(error), true); }
      }
      failedPolls = 0;
      requests = pending;
    } catch (error) {
      if (signal.aborted) return;
      const status = (error as {status?: number})?.status;
      const permanent = status !== undefined && status >= 400 && status < 500;
      // Only read-only polls are retried. Never repeat a submission on a
      // lost response, and stop immediately on loss of access.
      if (!polling || permanent || ++failedPolls > 2) {
        for (const item of requests) fail(item, dashboardError(error), permanent);
        return;
      }
    }
    if (requests.length && !signal.aborted) {
      await pause(Math.min(delay, until - Date.now()), signal);
      delay = Math.min(3000, delay * 2);
    }
  }
}
