'use client';
import { useScopedSession } from '@/components/AppShell';
import { call } from '@/features/people/model';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type CompletedRecentTask, type DashboardStats, type Task } from '@/lib/api';
import { metricsClient } from '@/lib/api/metrics';
import { dashboardBlocks, taskListRequest } from '@/lib/dashboardLayout';
import { dashboardError, dashboardQuery, dashboardSignal, loadDashboardBatch } from '@/lib/dashboardRequests';
import type { DashboardDocument, DashboardRange } from '@/lib/dashboardTypes';
import type { MetricsBatchRequest, MetricsScope } from '@/lib/metricsTypes';
import { createMetricsRecoveryGate } from '@/lib/metricsRecovery';
import { beginDashboardRefresh, finishDashboardMetric, type DashboardMetricSnapshot, type DashboardMetricState } from '@/lib/dashboardMetricState';

export type { DashboardMetricState } from '@/lib/dashboardMetricState';
export interface DashboardTaskList { tasks?: Task[]; total?: number; error?: string; busy: boolean }
export interface DashboardOperations {
  stats?: DashboardStats; tasks?: CompletedRecentTask[]; statsError?: string; tasksError?: string;
  statsBusy: boolean; tasksBusy: boolean; taskLists?: Record<string, DashboardTaskList>;
  retry: (id: string) => void;
}
export interface DashboardWindow { from?: string; to?: string; range?: DashboardRange; timezone: string }
export function useDashboardData(page: DashboardDocument, scope: MetricsScope, window: DashboardWindow, refresh: number,
  revision: string | undefined, viewer: number | undefined, enabled: boolean, initialDeadline: number) {
  const named = useScopedSession();
  const [snapshot, setSnapshot] = useState<DashboardMetricSnapshot>({ requestKey: '', data: {} });
  const recoverRef = useRef<(bindingId: string, queryId: string, manual?: boolean) => Promise<boolean>>(async () => false);
  const recover = useCallback((bindingId: string, queryId: string, manual?: boolean) => recoverRef.current(bindingId, queryId, manual), []);
  const lastRefresh = useRef(refresh);
  const deadline = useRef(initialDeadline);
  deadline.current = initialDeadline;
  // Layout, labels and formatting never trigger recalculation.
  const requestKey = JSON.stringify({ bindings: page.metrics.map(({ id, metric_revision_id, view }) => ({ id, metric_revision_id, view: view ? { ...view, sort: undefined } : undefined })), scope, window, revision, viewer });
  const data = enabled && snapshot.requestKey === requestKey ? snapshot.data : {};
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const input = JSON.parse(requestKey) as { bindings: DashboardDocument['metrics']; scope: MetricsScope; window: DashboardWindow; revision?:string };
    const initialDeadline = deadline.current;
    const force = refresh !== lastRefresh.current;
    lastRefresh.current = refresh;
    setSnapshot(current => beginDashboardRefresh(current, requestKey, input.bindings.map(binding => binding.id)));
    const groups = new Map<string, {ids: string[]; query: MetricsBatchRequest['queries'][number]['query']}>();
    const keys = new Map<string, string>();
    const loaded = new Map<string, DashboardMetricState>();
    const recovery = createMetricsRecoveryGate();
    const publish = (id: string, state: DashboardMetricState) => {
      if (controller.signal.aborted) return;
      const ids = groups.get(keys.get(id)!)?.ids ?? [id];
      for (const key of ids) loaded.set(key, state);
      setSnapshot(current => current.requestKey === requestKey ? {
        ...current, data: { ...current.data, ...Object.fromEntries(ids.map(key => [key, state.transient ? finishDashboardMetric(current.data[key],state) : state])) },
      } : current);
    };
    for (const binding of input.bindings) {
      try {
        const query = dashboardQuery(binding, input.scope, input.window.timezone);
        const key = JSON.stringify(query);
        keys.set(binding.id, key);
        const group = groups.get(key) ?? {ids: [], query};
        group.ids.push(binding.id);
        groups.set(key, group);
      } catch (error) { publish(binding.id, {busy: false, retryable:false, error: dashboardError(error)}); }
    }
    const { from, to, range } = input.window;
    const run = (queries: MetricsBatchRequest['queries'], manual: boolean, anchor: string, initialMs?: number) =>
      loadDashboardBatch({queries, dashboard:{revision:input.revision, from, to, range, anchor, refresh:manual}},
        metricsClient.queryMetricsBatch, controller.signal, publish, {initialMs});
    recoverRef.current = async (bindingId, queryId, manual = false) => {
      const key = keys.get(bindingId);
      const group = key && groups.get(key);
      const state = loaded.get(bindingId);
      if (!group || !state || controller.signal.aborted || state.background || state.busy) return false;
      if (queryId && state.result?.query_id !== queryId) return true;
      return recovery.run(key, async () => {
        publish(bindingId, {...state, busy:true, error:undefined});
        await run([{binding_id:bindingId,query:group.query,job_id:state.jobId}],true,new Date().toISOString());
      }, manual);
    };
    const load = () => {
      const anchor = new Date().toISOString();
      const queries = [...groups.values()].map(({ ids, query }) => ({ binding_id: ids[0], query }));
      // At most three lightweight queue requests. The worker bounds database
      // concurrency, and a slow group cannot hold up other HTTP responses.
      for (let i = 0; i < queries.length; i += 10) {
        void run(queries.slice(i, i + 10), force, anchor, initialDeadline ? initialDeadline - Date.now() : undefined);
      }
    };
    const debounce = setTimeout(load, force || initialDeadline ? 0 : 150);
    return () => { clearTimeout(debounce); controller.abort(); };
  }, [requestKey, refresh, enabled]);

  // Stop showing an old value after five minutes even if the worker or
  // connection stays down. Successful current results remain visible.
  useEffect(() => {
    const expires = (state:DashboardMetricState) => state.result && (state.background || state.error)
      ? Math.min(Date.parse(state.result.as_of)+300000, state.result.expires_at ? Date.parse(state.result.expires_at) : Infinity) : Infinity;
    const next = Math.min(...Object.values(snapshot.data).map(expires));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setSnapshot(current => ({
      ...current, data: Object.fromEntries(Object.entries(current.data).map(([id,state]) =>
        [id, expires(state) <= Date.now() ? {...state,result:undefined} : state])),
    })), Math.max(0,next - Date.now()));
    return () => clearTimeout(timer);
  },[snapshot]);

  const [operations, setOperations] = useState<Omit<DashboardOperations,'retry'>>({statsBusy:false,tasksBusy:false});
  const operationRetry = useRef<(id:string)=>void>(()=>{});
  const blocks = dashboardBlocks(page);
  const needsStats = blocks.some(block => block.type === 'operation' && !['completed_tasks','links'].includes(block.operation));
  const needsTasks = blocks.some(block => block.type === 'operation' && block.operation === 'completed_tasks');
  const taskListKey = JSON.stringify(blocks.flatMap(block => block.type === 'task_list' ? [[block.id, taskListRequest(block, scope)]] : []));
  const project = scope.project_id;
  const invalidOperationalScope = Boolean(scope.workflow_id || scope.workflow_type || scope.task_type);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const initialDeadline = deadline.current;
    const lists = JSON.parse(taskListKey) as [string, ReturnType<typeof taskListRequest>][];
    const scopeError = invalidOperationalScope ? 'Operational blocks support project scope only.' : undefined;
    setOperations({ statsBusy:false, tasksBusy:false, statsError:scopeError, tasksError:scopeError });
    const update = (patch: Partial<DashboardOperations>) => {
      if (!controller.signal.aborted) setOperations(current => ({...current,...patch}));
    };
    const listState = (id:string, state:DashboardTaskList) => {
      if (!controller.signal.aborted) setOperations(current => ({...current,taskLists:{...current.taskLists,[id]:state}}));
    };
    const load = (id:string, retry=false) => {
      const signal = dashboardSignal(controller.signal, !retry && initialDeadline ? initialDeadline - Date.now() : 5000);
      if (id === 'stats' && needsStats && !scopeError) {
        update({statsBusy:true,statsError:undefined});
        void api.getStats(project,signal).then(stats=>update({stats,statsBusy:false}), e=>update({statsBusy:false,statsError:dashboardError(e)}));
      } else if (id === 'completed' && needsTasks && !scopeError) {
        update({tasksBusy:true,tasksError:undefined});
        void api.getCompletedRecent(24,project,signal).then(result=>update({tasks:result.tasks,tasksBusy:false}), e=>update({tasksBusy:false,tasksError:dashboardError(e)}));
      } else if (id.startsWith('list:')) {
        const key = id.slice(5);
        const request = lists.find(([name])=>name===key)?.[1];
        if (!request) return;
        listState(key,{busy:true});
        const params=new URLSearchParams({limit:String(request.limit),assignee:request.assignee??'',status:request.statuses.join(','),task_type:request.taskTypes?.join(',')??'',workflow_id:String(request.workflowId??''),project_id:String(request.projectId??'')});
        const list=named?call<{tasks:Task[];total:number}>('tasks?'+params,'GET',undefined,signal):api.getTaskList(request,signal);
        void list.then(result=>listState(key,{tasks:result.tasks,total:result.total,busy:false}), e=>listState(key,{busy:false,error:dashboardError(e)}));
      }
    };
    operationRetry.current = id => load(id,true);
    load('stats'); load('completed');
    for (const [id] of lists) load('list:'+id);
    return () => controller.abort();
  }, [taskListKey, needsStats, needsTasks, project, invalidOperationalScope, refresh, named, enabled]);
  return { data, operations: { ...operations, retry: (id:string)=>operationRetry.current(id) }, recover };
}
