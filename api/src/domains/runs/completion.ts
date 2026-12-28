import type { TokenUsage } from './tokenUsage';
import type { Db } from '../../db/adapter/types';

export const MISSING_OUTCOME = 'missing_required_outcome';

export function missingRequiredOutcome(
  run: { lifecycle_outcome_posted_at?: unknown; task_outcome?: unknown },
  success: boolean,
  required: boolean,
): boolean {
  return success && required && !run.lifecycle_outcome_posted_at && !run.task_outcome;
}

// Always acquire the task first, then read the run again under lock. A displaced
// run may record its own process exit but must never route or throttle a successor.
export async function lockCompletion(db: Db, instanceId: number): Promise<boolean> {
  const task = await db.get<{ id: number; active_instance_id: number | null }>(`
    SELECT id, active_instance_id FROM tasks
    WHERE id = (SELECT task_id FROM job_instances WHERE id = ?) FOR UPDATE
  `, instanceId);
  await db.get('SELECT id FROM job_instances WHERE id = ? FOR UPDATE', instanceId);
  if (!task) return true;
  if (task.active_instance_id != null && task.active_instance_id !== instanceId) return false;
  return !await db.get('SELECT 1 FROM job_instances WHERE task_id = ? AND id > ? LIMIT 1', task.id, instanceId);
}

// Native events, OpenClaw, reconciliation and HTTP callbacks compete for this
// same transition. Only the winner may emit history or spend a retry.
export async function claimCompletion(db: Db, input: {
  instanceId: number;
  status: string;
  success: boolean;
  endedAt: string;
  error: string | null;
  source: string;
  failureCode: string | null;
  tokenUsage: TokenUsage;
}) {
  const { endedAt, tokenUsage } = input;
  return db.run(`
    UPDATE job_instances
    SET status = ?,
        started_at = COALESCE(started_at, ?),
        completed_at = COALESCE(completed_at, ?),
        runtime_ended_at = COALESCE(runtime_ended_at, ?),
        runtime_end_success = COALESCE(runtime_end_success, ?),
        runtime_end_error = COALESCE(?, runtime_end_error),
        runtime_end_source = COALESCE(?, runtime_end_source),
        failure_code = COALESCE(?, failure_code),
        token_input = COALESCE(?, token_input),
        token_output = COALESCE(?, token_output),
        token_total = COALESCE(?, token_total)
    WHERE id = ?
      AND status IN ('queued', 'dispatched', 'running')
      AND runtime_ended_at IS NULL AND stop_requested_at IS NULL
  `, input.status, endedAt, endedAt, endedAt, input.success ? 1 : 0, input.error, input.source,
  input.failureCode, tokenUsage.input, tokenUsage.output, tokenUsage.total, input.instanceId);
}
