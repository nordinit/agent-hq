import { apiFetch } from './http';
import type { CompletedRecentResponse, DashboardStats, LogEntry, LogPage, LogParams } from './types';

function logQuery(params?: LogParams) {
  const qs = new URLSearchParams();
  if (params?.agent_id) qs.set('agent_id', String(params.agent_id));
  if (params?.level) qs.set('level', params.level);
  if (params?.from) qs.set('from', params.from);
  if (params?.to) qs.set('to', params.to);
  if (params?.limit) qs.set('limit', String(params.limit));
  if (params?.instance_id) qs.set('instance_id', String(params.instance_id));
  if (params?.q) qs.set('q', params.q);
  if (params?.before && params.before_id) {
    qs.set('before', params.before);
    qs.set('before_id', String(params.before_id));
  }
  return qs;
}

export const observabilityClient = {
getLogs: (params?: LogParams) => {
  const query = logQuery(params).toString();
  return apiFetch<LogEntry[]>(`/api/v1/logs${query ? `?${query}` : ''}`);
},
getLogPage: (params: LogParams) => {
  const qs = logQuery(params);
  qs.set('page', '1');
  return apiFetch<LogPage>(`/api/v1/logs?${qs}`);
},
// Stats
getStats: (projectId?: number | null, signal?: AbortSignal) => {
  const qs = new URLSearchParams();
  if (projectId) qs.set('project_id', String(projectId));
  const query = qs.toString();
  return apiFetch<DashboardStats>(`/api/v1/stats${query ? `?${query}` : ''}`, {signal});
},
getCompletedRecent: (hours = 24, projectId?: number | null, signal?: AbortSignal) => {
  const qs = new URLSearchParams({ hours: String(hours) });
  if (projectId) qs.set('project_id', String(projectId));
  return apiFetch<CompletedRecentResponse>(`/api/v1/tasks/completed-recent?${qs.toString()}`, {signal});
},
};
