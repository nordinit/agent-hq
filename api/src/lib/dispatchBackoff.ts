import type { Db } from '../db/adapter/types';
import { writeTaskHistory } from '../domains/tasks/history';
import { MISSING_OUTCOME } from '../domains/runs/completion';
import { createNotificationRecord } from './notifications';
import { nowTimestamp, parseTimestamp, timestampFromEpochMs } from './timestamps';

export const MAX_DISPATCH_FAILURE_BACKOFF_SECONDS = 1800;
const base = Number(process.env.DISPATCH_FAILURE_BACKOFF_SECONDS ?? 120);
export const DISPATCH_FAILURE_BACKOFF_SECONDS = Number.isFinite(base) && base >= 1
  ? Math.min(Math.floor(base), MAX_DISPATCH_FAILURE_BACKOFF_SECONDS) : 120;

export function dispatchFailureBackoffSeconds(count: number): number {
  const multiplier = count <= 1 ? 1 : count === 2 ? 5 : 15;
  return Math.min(DISPATCH_FAILURE_BACKOFF_SECONDS * multiplier, MAX_DISPATCH_FAILURE_BACKOFF_SECONDS);
}

export interface DispatchRetry {
  instanceId: number;
  code: string;
  agentId: number;
  firstAgentId: number;
  firstInstanceId: number;
  nextAt: number | null;
  provider: string | null;
  firstAt: string;
  lastAt: string;
  count: number;
  hold: 'review_required' | 'retry_limit' | 'daily_limit' | 'setup' | null;
  providerUntil: number | null;
  granted?: boolean;
}

interface Failure {
  taskId: number;
  instanceId: number;
  code: string;
  permanent?: boolean;
  unsafe?: boolean;
  providerUntil?: unknown;
  startup?: boolean;
  moved?: boolean;
}

function providerDeadline(value: unknown): number | null {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// Called only by the winner of the terminal claim, inside its transaction.
// The queued preparation instance is also the unique ID for a failed launch.
export async function recordDispatchFailure(db: Db, failure: Failure) {
  const { taskId, instanceId, code } = failure;
  const task = await db.get<{
    tenant_id: number | null; retry_count: number; dispatch_retry: DispatchRetry | null;
    safe: boolean; provider: string | null; agent_id: number; status: string; workflow_id: number;
  }>(`SELECT t.tenant_id, t.retry_count, t.dispatch_retry, t.status, t.workflow_id, j.agent_id,
             a.preferred_provider AS provider, t.status = ANY(w.safe_outcome_retry_statuses) AS safe
      FROM tasks t JOIN job_instances j ON j.task_id = t.id
      JOIN workflows w ON w.id = t.workflow_id LEFT JOIN agents a ON a.id = j.agent_id
      WHERE t.id = ? AND j.id = ? FOR UPDATE OF t`, taskId, instanceId);
  if (!task) throw new Error('Dispatch failure has no matching task and run');
  const prior = task.dispatch_retry;
  const count = task.retry_count + 1;
  const now = nowTimestamp();
  const day = timestampFromEpochMs(Date.now() - 86400000);
  const recent = await db.value<number>(`SELECT count(*) FROM task_history
    WHERE tenant_id IS NOT DISTINCT FROM ?::bigint AND task_id = ? AND field = 'dispatch_failure' AND created_at > ?`,
    task.tenant_id, taskId, day) ?? 0;
  const missing = code === MISSING_OUTCOME;
  const hold = missing && (!task.safe || failure.unsafe) ? 'review_required'
    : recent >= 10 ? 'daily_limit'
    : failure.permanent ? 'setup'
    : prior?.granted || count >= (missing ? 2 : 4) ? 'retry_limit' : null;
  const same = prior?.code === code && prior.provider === task.provider;
  const providerUntil = code === 'provider_limit' ? providerDeadline(failure.providerUntil) : null;
  const anchor = parseTimestamp(now)!.getTime();
  const nextAt = Math.max(anchor + dispatchFailureBackoffSeconds(count) * 1000, providerUntil ?? 0);
  const state: DispatchRetry = {
    code, instanceId, count, hold, lastAt: now, providerUntil, provider: task.provider,
    agentId: task.agent_id, firstAgentId: same ? prior.firstAgentId : task.agent_id,
    nextAt: hold ? null : nextAt,
    firstAt: same ? prior.firstAt : now,
    firstInstanceId: same ? prior.firstInstanceId : instanceId,
  };
  const backoffSeconds = Math.ceil((nextAt - anchor) / 1000);
  await db.run('UPDATE tasks SET retry_count = ?, dispatched_at = ?, dispatch_retry = ?::jsonb WHERE id = ?',
    count, now, JSON.stringify(state), taskId);
  await writeTaskHistory(db, taskId, 'dispatcher', 'dispatch_failure', null,
    JSON.stringify({ ...state, workflowId: task.workflow_id, status: task.status, agentId: task.agent_id, backoffSeconds }), false);
  // Notification records become visible with the transaction. No external sends.
  if (task.tenant_id != null && hold && (!failure.moved || hold === 'daily_limit') && !failure.startup) {
    await createNotificationRecord(db, {
      tenantId: task.tenant_id, type: 'task_dispatch_held', source: 'dispatcher', outlet: 'agent_hq',
      title: `Task #${taskId} needs review`,
      body: `${code} on run #${instanceId}. Automatic dispatch held (${hold}). Review the run before continuing.`,
      metadata: { taskId, ...state },
    });
  }
  const key = JSON.stringify([task.agent_id, code, task.provider]);
  await writeTaskHistory(db, taskId, 'dispatcher', 'dispatch_agent_failure', null, key, false);
  const matches = await db.value<number>(`SELECT count(*) FROM task_history
    WHERE tenant_id = ? AND field = 'dispatch_agent_failure' AND new_value = ? AND created_at > ?`,
    task.tenant_id, key, timestampFromEpochMs(Date.now() - 900000));
  if (task.tenant_id != null && matches === 5) {
    await createNotificationRecord(db, {
      tenantId: task.tenant_id, type: 'agent_dispatch_failures', source: 'dispatcher', outlet: 'agent_hq',
      title: `Agent #${task.agent_id} failed five times in 15 minutes`,
      body: `Review ${code} on task #${taskId}, run #${instanceId}.`,
      metadata: { agentId: task.agent_id, taskId, instanceId, code },
    });
  }
  return { retryCount: count, backoffSeconds, hold };
}
