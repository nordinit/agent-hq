import { apiFetch, getApiBase } from './http';
import type { TaskBoardQuery, TaskBoardResponse, TaskLogPage, CreateTaskPayload, HistoricalTrace, RecurringTaskRun, RecurringTaskRunNowResponse, RecurringTaskSeries, RecurringTaskSeriesDetail, RecurringTaskSeriesInput, RecurringTaskSeriesListResponse, ResolvedTaskFieldSchemaResponse, Task, TaskAttachment, TaskHistory, TaskNote, TaskRelationship } from './types';

export function taskLogPageQuery(params: { limit: number; beforeId?: number | null }, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams({ limit: String(params.limit), ...extra });
  if (params.beforeId != null) query.set('before_id', String(params.beforeId));
  return query.toString();
}

export function taskBoardQuery(params: TaskBoardQuery): string {
  const query = new URLSearchParams();
  if (params.projectId != null) query.set('project_id', String(params.projectId));
  if (params.workflowIds?.length) query.set('workflow_id', params.workflowIds.join(','));
  if (params.assignee) query.set('assignee',params.assignee);
  if (params.q?.trim()) query.set('q', params.q.trim());
  if (params.taskType) query.set('task_type', params.taskType);
  if (params.liveInstancesOnly) query.set('live_instances_only', 'true');
  if (params.perStatusLimit != null) query.set('per_status_limit', String(params.perStatusLimit));
  if (params.includeClosed) query.set('include_closed', 'true');
  const expanded = Object.entries(params.expanded ?? {}).filter(([, limit]) => limit > 0);
  if (expanded.length > 0) query.set('expand', expanded.map(([bucket, limit]) => `${bucket}:${limit}`).join(','));
  return query.toString();
}

export const tasksClient = {
// Tasks
getTasks: (projectId?: number, workflowId?: number, filters?: { origin_task_id?: number; defect_type?: string; status?: string; include_closed?: boolean; live_instances_only?: boolean }) => {
  const qs = new URLSearchParams();
  if (projectId) qs.set('project_id', String(projectId));
  if (workflowId) qs.set('workflow_id', String(workflowId));
  if (filters?.origin_task_id != null) qs.set('origin_task_id', String(filters.origin_task_id));
  if (filters?.defect_type) qs.set('defect_type', filters.defect_type);
  if (filters?.status) qs.set('status', filters.status);
  if (filters?.include_closed) qs.set('include_closed', 'true');
  if (filters?.live_instances_only) qs.set('live_instances_only', 'true');
  const q = qs.toString();
  return apiFetch<Task[]>(`/api/v1/tasks${q ? `?${q}` : ''}`);
},
/** Newest tasks matching statuses and task types; the API caps limit at 500. */
getTaskList: (params: { assignee?:string; projectId?: number; workflowId?: number; statuses: string[]; taskTypes?: string[]; limit: number }, signal?: AbortSignal) => {
  const qs = new URLSearchParams({ status: params.statuses.join(','), limit: String(params.limit) });
  if(params.assignee) qs.set('assignee',params.assignee);
  if (params.projectId) qs.set('project_id', String(params.projectId));
  if (params.workflowId) qs.set('workflow_id', String(params.workflowId));
  if (params.taskTypes?.length) qs.set('task_type', params.taskTypes.join(','));
  return apiFetch<{ tasks: Task[]; total: number }>(`/api/v1/tasks?${qs.toString()}`, {signal});
},
searchTasks: (q: string, excludeId?: number, filters?: { project_id?: number | null; workflow_id?: number | null }) => {
  const qs = new URLSearchParams({ q });
  if (excludeId != null) qs.set('exclude_id', String(excludeId));
  if (filters?.project_id != null) qs.set('project_id', String(filters.project_id));
  if (filters?.workflow_id != null) qs.set('workflow_id', String(filters.workflow_id));
  return apiFetch<{ id: number; title: string; status: string }[]>(`/api/v1/tasks/search?${qs}`);
},
getTask: (id: number) => apiFetch<Task>(`/api/v1/tasks/${id}`),
getTaskRelationships: (taskId: number) =>
  apiFetch<{ relationships: TaskRelationship[] }>(`/api/v1/tasks/${taskId}/relationships`),
createTaskRelationship: (taskId: number, data: { target_task_id: number; relationship_type_key: string; metadata?: Record<string, unknown>; created_by?: string }) =>
  apiFetch<TaskRelationship>(`/api/v1/tasks/${taskId}/relationships`, { method: 'POST', body: JSON.stringify(data) }),
deleteTaskRelationship: (taskId: number, relationshipId: number) =>
  apiFetch<{ ok: true; deleted_id: number }>(`/api/v1/tasks/${taskId}/relationships/${relationshipId}`, { method: 'DELETE' }),
createTask: (data: Partial<Task> | CreateTaskPayload) =>
  apiFetch<Task>('/api/v1/tasks', { method: 'POST', body: JSON.stringify(data) }),
updateTask: (id: number, data: Partial<Task>) =>
  apiFetch<Task>(`/api/v1/tasks/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
resolveTaskFieldSchema: (params: { workflow_id?: number | null; task_type?: string | null }) => {
  const qs = new URLSearchParams();
  if (params.workflow_id !== undefined && params.workflow_id !== null) qs.set('workflow_id', String(params.workflow_id));
  if (params.task_type !== undefined && params.task_type !== null) qs.set('task_type', params.task_type);
  return apiFetch<ResolvedTaskFieldSchemaResponse>(`/api/v1/tasks/field-schema/resolve?${qs.toString()}`);
},
deleteTask: (id: number) =>
  apiFetch<{ ok: boolean }>(`/api/v1/tasks/${id}`, { method: 'DELETE' }),
getRecurringTaskSeries: (params?: { project_id?: number | null; workflow_id?: number | null;  enabled?: boolean | null; limit?: number; offset?: number }) => {
  const qs = new URLSearchParams();
  if (params?.project_id) qs.set('project_id', String(params.project_id));
  if (params?.workflow_id) qs.set('workflow_id', String(params.workflow_id));
  else if (params?.workflow_id) qs.set('workflow_id', String(params.workflow_id));
  if (params?.enabled !== undefined && params.enabled !== null) qs.set('enabled', String(params.enabled));
  if (params?.limit) qs.set('limit', String(params.limit));
  if (params?.offset) qs.set('offset', String(params.offset));
  const query = qs.toString();
  return apiFetch<RecurringTaskSeriesListResponse>(`/api/v1/recurring-task-series${query ? `?${query}` : ''}`);
},
getRecurringTaskSeriesDetail: (id: number) =>
  apiFetch<RecurringTaskSeriesDetail>(`/api/v1/recurring-task-series/${id}`),
createRecurringTaskSeries: (data: RecurringTaskSeriesInput) =>
  apiFetch<RecurringTaskSeries>(`/api/v1/recurring-task-series`, { method: 'POST', body: JSON.stringify(data) }),
updateRecurringTaskSeries: (id: number, data: Partial<RecurringTaskSeriesInput>) =>
  apiFetch<RecurringTaskSeries>(`/api/v1/recurring-task-series/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
enableRecurringTaskSeries: (id: number) =>
  apiFetch<RecurringTaskSeries>(`/api/v1/recurring-task-series/${id}/enable`, { method: 'POST', body: JSON.stringify({ changed_by: 'User' }) }),
disableRecurringTaskSeries: (id: number) =>
  apiFetch<RecurringTaskSeries>(`/api/v1/recurring-task-series/${id}/disable`, { method: 'POST', body: JSON.stringify({ changed_by: 'User' }) }),
runRecurringTaskSeriesNow: (id: number) =>
  apiFetch<RecurringTaskRunNowResponse>(`/api/v1/recurring-task-series/${id}/run-now`, { method: 'POST', body: JSON.stringify({ changed_by: 'User' }) }),
deleteRecurringTaskSeries: (id: number) =>
  apiFetch<{ ok: true; deleted_id: number }>(`/api/v1/recurring-task-series/${id}`, { method: 'DELETE' }),
getRecurringTaskSeriesHistory: (id: number, limit = 25) =>
  apiFetch<{ series_id: number; runs: RecurringTaskRun[] }>(`/api/v1/recurring-task-series/${id}/history?limit=${limit}`),
cancelTask: (id: number) =>
  apiFetch<{ ok: boolean; task: Task }>(`/api/v1/tasks/${id}/cancel`, { method: 'POST' }),
stopTask: (id: number, reason?: string) =>
  apiFetch<{
    ok: boolean;
    had_active_run: boolean;
    task_was_paused: boolean;
    no_op: boolean;
    stop_result: {
      id: number;
      behavior: 'stop' | 'park' | 'requeue';
      result: 'confirmed_stopped' | 'already_gone' | 'stopped_runtime_uncertain';
      message: string;
      runtimeUncertain: boolean;
      taskId: number | null;
      taskStatusBefore: string | null;
      taskStatusAfter: string | null;
      clearedTaskLinkage: boolean;
    } | null;
    task: Task;
  }>(`/api/v1/tasks/${id}/stop`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason ?? null, changed_by: 'User' }),
  }),
pauseTask: (id: number, reason?: string) =>
  apiFetch<{ ok: boolean; task: Task }>(`/api/v1/tasks/${id}/pause`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason ?? null }),
  }),
retryDispatchOnce: (id: number, instanceId: number) =>
  apiFetch<{ ok: boolean; task: Task }>(`/api/v1/tasks/${id}/unpause`, {
    method: 'POST', body: JSON.stringify({ dispatch_retry_instance_id: instanceId }),
  }),
unpauseTask: (id: number, retryInstance?:number) =>
  apiFetch<{ ok: boolean; task: Task }>(`/api/v1/tasks/${id}/unpause`, { method: 'POST',body:retryInstance===undefined?undefined:JSON.stringify({retry_instance_id:retryInstance}) }),
addBlocker: (taskId: number, blockerId: number) =>
  apiFetch<Task>(`/api/v1/tasks/${taskId}/blockers`, {
    method: 'POST',
    body: JSON.stringify({ blocker_id: blockerId }),
  }),
removeBlocker: (taskId: number, blockerId: number) =>
  apiFetch<Task>(`/api/v1/tasks/${taskId}/blockers/${blockerId}`, { method: 'DELETE' }),
// Task Notes
getTaskNotes: (taskId: number) =>
  apiFetch<TaskNote[]>(`/api/v1/tasks/${taskId}/notes`),
// One page of notes, newest page first, each page oldest first. before_id pages back.
getTaskNotesPage: (taskId: number, params: { limit: number; beforeId?: number | null }) =>
  apiFetch<TaskLogPage<TaskNote>>(`/api/v1/tasks/${taskId}/notes?${taskLogPageQuery(params)}`),
createTaskNote: (taskId: number, data: { content: string }) =>
  apiFetch<TaskNote>(`/api/v1/tasks/${taskId}/notes`, {
    method: 'POST',
    body: JSON.stringify(data),
  }),
deleteTaskNote: (taskId: number, noteId: number) =>
  apiFetch<{ ok: boolean }>(`/api/v1/tasks/${taskId}/notes/${noteId}`, { method: 'DELETE' }),
// Task History
getTaskHistory: (taskId: number) =>
  apiFetch<TaskHistory[]>(`/api/v1/tasks/${taskId}/history`),
// One page of history, newest first. excludeInternal hides run bookkeeping; fields keeps only those.
getTaskHistoryPage: (taskId: number, params: { limit: number; beforeId?: number | null; excludeInternal?: boolean; fields?: string[] }) =>
  apiFetch<TaskLogPage<TaskHistory>>(`/api/v1/tasks/${taskId}/history?${taskLogPageQuery(params, {
    ...(params.excludeInternal ? { exclude_internal: '1' } : {}),
    ...(params.fields?.length ? { field: params.fields.join(',') } : {}),
  })}`),
// The task board: the newest tasks of each workflow/status column plus each column's total.
getTaskBoard: (params: TaskBoardQuery, init?: RequestInit) =>
  apiFetch<TaskBoardResponse>(`/api/v1/tasks/board?${taskBoardQuery(params)}`, init),
// Status history replayed against the routing graph, for the canvas overlay.
getTaskTrace: (taskId: number) =>
  apiFetch<HistoricalTrace>(`/api/v1/tasks/${taskId}/trace`),
// Task Attachments
getTaskAttachments: (taskId: number) =>
  apiFetch<TaskAttachment[]>(`/api/v1/tasks/${taskId}/attachments`),

uploadTaskAttachment: async (taskId: number, file: File, uploadedBy?: string) => {
  const formData = new FormData();
  formData.append('file', file);
  if (uploadedBy) formData.append('uploaded_by', uploadedBy);
  const res = await fetch(`${getApiBase()}/api/v1/tasks/${taskId}/attachments`, {
    method: 'POST',
    body: formData,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  return res.json() as Promise<TaskAttachment>;
},

deleteTaskAttachment: (taskId: number, attachmentId: number) =>
  apiFetch<{ ok: boolean }>(`/api/v1/tasks/${taskId}/attachments/${attachmentId}`, { method: 'DELETE' }),

getTaskAttachmentUrl: (taskId: number, attachmentId: number) =>
  `${getApiBase()}/api/v1/tasks/${taskId}/attachments/${attachmentId}/download`,
// Task Outcome
submitTaskOutcome: (taskId: number, data: { outcome: string; changed_by: string; summary?: string }) =>
  apiFetch<{ ok: boolean; prior_status: string; next_status: string; outcome: string; task: Task }>(
    `/api/v1/tasks/${taskId}/outcome`,
    { method: 'POST', body: JSON.stringify(data) }
  ),
updateReviewEvidence: (taskId: number, data: { review_branch?: string | null; review_commit?: string | null; review_url?: string | null; summary?: string; changed_by?: string }) =>
  apiFetch<Task>(`/api/v1/tasks/${taskId}/review-evidence`, { method: 'PUT', body: JSON.stringify(data) }),
updateQaEvidence: (taskId: number, data: { qa_verified_commit?: string | null; tested_url?: string | null; summary?: string; changed_by?: string }) =>
  apiFetch<Task>(`/api/v1/tasks/${taskId}/qa-evidence`, { method: 'PUT', body: JSON.stringify(data) }),
updateDeployEvidence: (taskId: number, data: { merged_commit?: string | null; deployed_commit?: string | null; deploy_target?: string | null; deployed_at?: string | null; summary?: string; changed_by?: string }) =>
  apiFetch<Task>(`/api/v1/tasks/${taskId}/deploy-evidence`, { method: 'PUT', body: JSON.stringify(data) }),
updateLiveVerification: (taskId: number, data: { live_verified_by?: string | null; live_verified_at?: string | null; summary?: string; changed_by?: string }) =>
  apiFetch<Task>(`/api/v1/tasks/${taskId}/live-verification`, { method: 'PUT', body: JSON.stringify(data) }),
backfillReleaseIntegrity: () =>
  apiFetch<{ ok: boolean; total: number; flagged: number }>(`/api/v1/tasks/backfill-release-integrity`, { method: 'POST' }),
};
